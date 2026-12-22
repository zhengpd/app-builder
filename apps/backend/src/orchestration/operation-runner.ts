import type { Logger } from "pino";
import type { OperationPhase, OperationStatus } from "@app-builder/contracts";
import { ModelGateway, type UnifiedMessage } from "../agents/model-gateway.js";
import { CircuitBreakerTracker } from "../agents/runtime-engine.js";
import type { BackendEnv } from "../config/env.js";
import { commitDeliveryCandidate } from "../domains/delivery/delivery-gate-service.js";
import { isTerminalOperationStatus } from "../domains/operations/state-machine.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import { commitFilesToRef, initBareRepo } from "../infrastructure/git/bare-repo-manager.js";
import { repoDirExists, resolveRepoDir } from "../infrastructure/git/repo-paths.js";
import {
    InMemorySandboxProvider,
    type SandboxProvider,
} from "../infrastructure/sandbox/sandbox-provider.js";
import type { ObjectStore } from "../infrastructure/storage/local-object-store.js";
import {
    collectSandboxFiles,
    prepareSandboxWorkspace,
    type BuildVerifyResult,
} from "./build-verifier.js";
import { evaluateRepairAbort, recordFailedBuildVerification } from "./verification-recorder.js";
import { assembleInitialContext, type LoopCompactionState } from "./context-assembly.js";
import {
    checkAndPauseForDeliveryApproval,
    finalizePlanApproval,
    findReadyDeliveryCandidate,
    handoffApprovedPlanToBuild,
    loadAnsweredInteractions,
    recordPostCommitArtifacts,
} from "./delivery-approval-helper.js";
import {
    loadOperationContext,
    loadWorkspaceSeedFiles,
    type LoadedOpContext,
} from "./operation-loop.js";
import {
    appendAssistantMessage,
    buildDefaultRuntimeManifest,
    classifyOperationError,
    createDefaultModelGateway,
    prepareVerifiedBuildCandidate,
    recordOperationFailure,
    transitionOperationStatus,
} from "./orchestration-helpers.js";
import {
    buildRoleToolContext,
    checkLoopHaltedOrClarified,
    maybeAppendArchitectBrief,
    maybeAppendDesignerBrief,
    runQaVerifyStep,
    runTrackedRoleLoop,
} from "./role-orchestrator.js";
import type { ToolExecutionContext } from "./tool-executor.js";

export interface HandoverCommitContext {
    readonly projectId: bigint;
    readonly projectPublicId: string;
    readonly operationId: bigint;
    readonly versionId: string;
    readonly versionNumber: number;
}

export interface OperationRunnerDeps {
    readonly env: BackendEnv;
    readonly db: AppDatabase;
    readonly logger: Logger;
    readonly sandboxProvider: SandboxProvider;
    readonly modelGateway?: ModelGateway;
    readonly objectStore?: ObjectStore;
    readonly onHandoverCommit?: (ctx: HandoverCommitContext) => Promise<void>;
}

const SKIP_STATUSES = new Set<string>(["paused", "waiting_for_user", "cancelling"]);
const WORKSPACE_ROOT = "/workspace";

function setOpRunningPhase(
    db: AppDatabase,
    ctx: LoadedOpContext,
    phase: OperationPhase,
    markStarted = false,
): Promise<void> {
    return transitionOperationStatus(db, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        kind: ctx.operation.kind,
        status: "running",
        phase,
        markStarted,
    });
}

async function runPlanOperation(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
): Promise<void> {
    await setOpRunningPhase(deps.db, ctx, "planning", !ctx.operation.startedAt);
    const memProvider = new InMemorySandboxProvider();
    const sbx = await memProvider.provision({
        name: `plan-${ctx.operation.publicId}`,
        kind: "build",
        image: deps.env.AB_SANDBOX_IMAGE,
    });
    const seed = await loadWorkspaceSeedFiles(deps.env, deps.db, ctx);
    await prepareSandboxWorkspace(memProvider, sbx.id, seed, WORKSPACE_ROOT);
    const assembled = await assembleInitialContext(deps, ctx, "plan", "product_manager");
    await maybeAppendArchitectBrief(deps.db, ctx, gateway, assembled.messagesList);
    const loopRes = await runTrackedRoleLoop(
        {
            role: "product_manager",
            kind: "plan",
            title: "Requirements & Implementation Plan",
            goal: ctx.userPrompt,
        },
        {
            db: deps.db,
            ctx,
            gateway,
            toolCtx: buildRoleToolContext({
                db: deps.db,
                ctx,
                sandboxProvider: memProvider,
                sandboxId: sbx.id,
                workspaceRoot: WORKSPACE_ROOT,
                mode: "plan",
            }),
            mode: "plan",
            role: "product_manager",
            maxTurns: 8,
            messagesList: assembled.messagesList,
            breaker: new CircuitBreakerTracker(),
            contextWindowTokens: assembled.contextWindowTokens,
        },
    );
    if (await checkLoopHaltedOrClarified(deps.db, ctx, loopRes, "Plan aborted")) return;
    await finalizePlanApproval(deps.db, ctx, loopRes);
}

interface VerifyCycleResult {
    readonly ok: boolean;
    readonly durationMs: number;
    readonly errorCode?: string;
    readonly errorSummary?: string;
    readonly verifyResult?: BuildVerifyResult;
}

interface RepairCycleInput {
    readonly deps: OperationRunnerDeps;
    readonly ctx: LoadedOpContext;
    readonly gateway: ModelGateway;
    readonly toolCtx: ToolExecutionContext;
    readonly messagesList: UnifiedMessage[];
    readonly breaker: CircuitBreakerTracker;
    readonly contextWindowTokens: number;
    readonly compactionState: LoopCompactionState;
}

async function executeRepairRound(
    input: RepairCycleInput & {
        readonly round: number;
        readonly maxRounds: number;
        readonly errorLogs: string;
    },
): Promise<boolean> {
    await setOpRunningPhase(input.deps.db, input.ctx, "repairing");
    input.messagesList.push({
        role: "user",
        content: [
            {
                type: "text",
                text: `Build/health verification failed (round ${input.round + 1}/${input.maxRounds}). Fix the root cause and call finish_build:\n\n${input.errorLogs}`,
            },
        ],
    });
    const repairRes = await runTrackedRoleLoop(
        {
            role: "engineer",
            kind: "repair",
            title: `Repair Build Round ${input.round + 1}`,
            goal: input.errorLogs,
        },
        {
            db: input.deps.db,
            ctx: input.ctx,
            gateway: input.gateway,
            toolCtx: input.toolCtx,
            mode: "build",
            role: "engineer",
            maxTurns: 8,
            messagesList: input.messagesList,
            breaker: input.breaker,
            contextWindowTokens: input.contextWindowTokens,
            compactionState: input.compactionState,
        },
    );
    return !repairRes.stopped;
}

async function runBuildAndRepairCycle(input: RepairCycleInput): Promise<VerifyCycleResult> {
    const startedAt = Date.now();
    const maxRounds = input.deps.env.AB_MAX_REPAIR_ROUNDS;

    for (let round = 0; round <= maxRounds; round += 1) {
        await setOpRunningPhase(input.deps.db, input.ctx, "verifying");
        const verifyRes = await runQaVerifyStep({
            db: input.deps.db,
            ctx: input.ctx,
            sandboxProvider: input.deps.sandboxProvider,
            sandboxId: input.toolCtx.sandboxId,
            workspaceRoot: WORKSPACE_ROOT,
            round,
        });
        const elapsed = Date.now() - startedAt;
        if (verifyRes.ok) return { ok: true, durationMs: elapsed, verifyResult: verifyRes };
        if (round === maxRounds) {
            return {
                ok: false,
                durationMs: elapsed,
                errorCode: "BUILD_FAILED",
                errorSummary: verifyRes.errorSummary ?? "Build verification failed.",
                verifyResult: verifyRes,
            };
        }
        const aborted = evaluateRepairAbort(input.breaker, verifyRes, elapsed);
        if (aborted) return aborted;
        const continued = await executeRepairRound({
            ...input,
            round,
            maxRounds,
            errorLogs: verifyRes.errorSummary ?? verifyRes.buildLogs,
        });
        if (!continued) return { ok: false, durationMs: Date.now() - startedAt };
    }
    return { ok: false, durationMs: Date.now() - startedAt, errorCode: "BUILD_FAILED" };
}

async function finalizeCommittedCandidate(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    candidateId: bigint,
    summary: string,
    deliveryVisibility: "keep_public" | "make_private",
): Promise<void> {
    const committed = await commitDeliveryCandidate(deps.db, {
        projectId: ctx.project.id,
        operationId: ctx.operation.id,
        candidateId,
        summary,
        runtimeManifest: buildDefaultRuntimeManifest(),
        deliveryVisibility,
    });
    if (deps.onHandoverCommit) {
        await deps.onHandoverCommit({
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            versionId: committed.versionId,
            versionNumber: committed.versionNumber,
        });
    }
    await recordPostCommitArtifacts(deps.db, ctx, committed, summary);
    await appendAssistantMessage(deps.db, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        conversationId: ctx.conversation.id,
        conversationPublicId: ctx.conversation.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        type: "delivery_result",
        content: `${summary}\n\nVersion v${committed.versionNumber} is now ready.`,
        metadata: { versionId: committed.versionId, versionNumber: committed.versionNumber },
    });
}

async function commitSandboxBuildOutput(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    sandboxId: string,
    summary: string,
    durationMs: number,
    verifyResult?: BuildVerifyResult,
): Promise<void> {
    const collected = await collectSandboxFiles(deps.sandboxProvider, sandboxId, WORKSPACE_ROOT);
    const repoDir = resolveRepoDir(deps.env.AB_DATA_ROOT, ctx.repo.repositoryKey);
    if (!repoDirExists(deps.env.AB_DATA_ROOT, ctx.repo.repositoryKey)) await initBareRepo(repoDir);
    const commitRes = await commitFilesToRef({
        repoDir,
        ref: "refs/heads/main",
        message: summary.slice(0, 200),
        files: collected,
    });
    const prepared = await prepareVerifiedBuildCandidate(deps.db, {
        projectId: ctx.project.id,
        operationId: ctx.operation.id,
        repositoryId: ctx.repo.id,
        commitOid: commitRes.commitSha,
        gitRef: commitRes.ref,
        baseVersionId: ctx.operation.baseVersionId,
        expectedCurrentVersionId: ctx.operation.expectedCurrentVersionId,
        imageDigest: deps.env.AB_SANDBOX_IMAGE,
        summary,
        buildDurationMs: durationMs,
        verifyResult,
    });
    const paused = await checkAndPauseForDeliveryApproval(
        deps.db,
        ctx,
        {
            id: prepared.candidateId,
            publicId: prepared.candidatePublicId,
            commitOid: prepared.commitOid,
            hadPublicConfirmationGate: prepared.hadPublicConfirmationGate,
        },
        summary,
    );
    if (!paused) {
        await finalizeCommittedCandidate(deps, ctx, prepared.candidateId, summary, "keep_public");
    }
}

async function verifyAndCommitSandboxBuild(
    input: RepairCycleInput & { readonly summary: string },
): Promise<void> {
    const verifyOutcome = await runBuildAndRepairCycle(input);
    if (!verifyOutcome.ok) {
        if (!verifyOutcome.errorCode) return;
        const summary = verifyOutcome.errorSummary ?? "Build verification failed";
        await recordFailedBuildVerification(input.deps.db, input.deps.logger, {
            ctx: input.ctx,
            imageDigest: input.deps.env.AB_SANDBOX_IMAGE,
            errorCode: verifyOutcome.errorCode,
            errorSummary: summary,
            verifyResult: verifyOutcome.verifyResult,
            durationMs: verifyOutcome.durationMs,
        });
        throw Object.assign(new Error(summary), { errorCode: verifyOutcome.errorCode });
    }
    await commitSandboxBuildOutput(
        input.deps,
        input.ctx,
        input.toolCtx.sandboxId,
        input.summary,
        verifyOutcome.durationMs,
        verifyOutcome.verifyResult,
    );
}

async function runBuildInSandbox(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    sandboxId: string,
): Promise<void> {
    const assembled = await assembleInitialContext(deps, ctx, "build", "engineer");
    if (await maybeAppendDesignerBrief(deps.db, ctx, gateway, assembled.messagesList)) {
        await setOpRunningPhase(deps.db, ctx, "implementing");
    }
    const seed = await loadWorkspaceSeedFiles(deps.env, deps.db, ctx);
    await prepareSandboxWorkspace(
        deps.sandboxProvider,
        sandboxId,
        [...seed, ...assembled.webAssetFiles],
        WORKSPACE_ROOT,
    );
    const shared: RepairCycleInput = {
        deps,
        ctx,
        gateway,
        toolCtx: buildRoleToolContext({
            db: deps.db,
            ctx,
            sandboxProvider: deps.sandboxProvider,
            sandboxId,
            workspaceRoot: WORKSPACE_ROOT,
            mode: "build",
        }),
        messagesList: assembled.messagesList,
        breaker: new CircuitBreakerTracker({ maxRepairRounds: deps.env.AB_MAX_REPAIR_ROUNDS }),
        contextWindowTokens: assembled.contextWindowTokens,
        compactionState: { compactions: 0 },
    };
    const loopRes = await runTrackedRoleLoop(
        {
            role: "engineer",
            kind: "implement",
            title: "Implement Application Changes",
            goal: ctx.userPrompt,
        },
        { db: deps.db, ...shared, mode: "build", role: "engineer", maxTurns: 15 },
    );
    if (await checkLoopHaltedOrClarified(deps.db, ctx, loopRes, "Build loop aborted")) return;
    await verifyAndCommitSandboxBuild({
        ...shared,
        summary: loopRes.finished?.summary || loopRes.finalText || "Build succeeded.",
    });
}

async function runBuildOperation(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
): Promise<void> {
    await setOpRunningPhase(deps.db, ctx, "building", !ctx.operation.startedAt);
    const sandbox = await deps.sandboxProvider.provision({
        name: `build-${ctx.operation.publicId}`,
        kind: "build",
        image: deps.env.AB_SANDBOX_IMAGE,
        workingDir: WORKSPACE_ROOT,
        command: ["sh", "-c", "trap 'exit 0' TERM INT; while true; do sleep 60; done"],
        labels: { projectId: ctx.project.publicId, operationId: ctx.operation.publicId },
    });
    try {
        await runBuildInSandbox(deps, ctx, gateway, sandbox.id);
    } finally {
        await deps.sandboxProvider.terminate(sandbox.id).catch((err) => {
            deps.logger.warn({ err, sandboxId: sandbox.id }, "Failed to terminate build sandbox");
        });
    }
}

async function handleOperationFailure(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    error: unknown,
): Promise<void> {
    const { errorCode, userMessage, detail } = classifyOperationError(error);
    deps.logger.error(
        {
            err: error,
            project_id: ctx.project.publicId,
            operation_id: ctx.operation.publicId,
            error_code: errorCode,
        },
        "Agent operation failed",
    );
    await recordOperationFailure(deps.db, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        conversationId: ctx.conversation.id,
        conversationPublicId: ctx.conversation.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        kind: ctx.operation.kind,
        failedPhase: (ctx.operation.phase as OperationPhase | null) ?? null,
        errorCode,
        userMessage,
        errorDetail: detail,
    });
}

async function tryHandleInteractionResume(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
): Promise<boolean> {
    const answered = await loadAnsweredInteractions(deps.db, ctx.operation.id);
    if (ctx.operation.kind === "plan" && answered.some((i) => i.kind === "plan_approval")) {
        await handoffApprovedPlanToBuild(deps.db, ctx);
        return true;
    }
    const ans = answered.find(
        (i) => i.kind === "delivery_confirmation" || i.kind === "delivery_approval",
    );
    if (ctx.operation.kind !== "build" || !ans) return false;
    const ready = await findReadyDeliveryCandidate(deps.db, ctx.project.id, ctx.operation.id);
    if (!ready) return false;
    await setOpRunningPhase(deps.db, ctx, "delivering");
    const dec = (ans.decisionPayload ?? {}) as Record<string, unknown>;
    const vis = dec.deliveryVisibility === "make_private" ? "make_private" : "keep_public";
    const prompt = (ans.promptPayload ?? {}) as Record<string, unknown>;
    const summary = String(prompt.summary ?? "Build delivery confirmed.");
    await finalizeCommittedCandidate(deps, ctx, ready.id, summary, vis);
    return true;
}

export async function executeAgentOperation(
    deps: OperationRunnerDeps,
    input: { projectPublicId: string; operationPublicId: string },
): Promise<void> {
    const ctx = await loadOperationContext(deps.db, input.projectPublicId, input.operationPublicId);
    if (!ctx) {
        deps.logger.warn(input, "Agent operation context not found; skipping");
        return;
    }
    const status = ctx.operation.status as OperationStatus;
    if (isTerminalOperationStatus(status) || SKIP_STATUSES.has(status)) return;
    const gateway = deps.modelGateway ?? createDefaultModelGateway(deps.env);
    try {
        if (await tryHandleInteractionResume(deps, ctx)) return;
        if (ctx.operation.kind === "plan") await runPlanOperation(deps, ctx, gateway);
        else await runBuildOperation(deps, ctx, gateway);
    } catch (error) {
        await handleOperationFailure(deps, ctx, error);
    }
}
