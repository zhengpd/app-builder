import { createHash } from "node:crypto";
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
    runBuildAndVerify,
} from "./build-verifier.js";
import { assembleInitialContext, type LoopCompactionState } from "./context-assembly.js";
import {
    checkAndPauseForDeliveryApproval,
    finalizeClarificationRequest,
    finalizePlanApproval,
    findReadyDeliveryCandidate,
    handoffApprovedPlanToBuild,
    loadAnsweredInteractions,
    recordPostCommitArtifacts,
} from "./delivery-approval-helper.js";
import {
    loadOperationContext,
    loadWorkspaceSeedFiles,
    runModelToolLoop,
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
import { DEFAULT_LOCKED_PATHS, type ToolExecutionContext } from "./tool-executor.js";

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

function buildToolContext(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    sandboxProvider: SandboxProvider,
    sandboxId: string,
    mode: "plan" | "build",
): ToolExecutionContext {
    return {
        sandboxProvider,
        sandboxId,
        workspaceRoot: WORKSPACE_ROOT,
        lockedPaths: DEFAULT_LOCKED_PATHS,
        mode,
        role: mode === "plan" ? "product_manager" : "engineer",
        db: deps.db,
        projectId: ctx.project.id,
        operationId: ctx.operation.id,
        runId: ctx.run.operationId,
    };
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
    const loopRes = await runModelToolLoop({
        db: deps.db,
        ctx,
        gateway,
        toolCtx: buildToolContext(deps, ctx, memProvider, sbx.id, "plan"),
        mode: "plan",
        role: "product_manager",
        maxTurns: 8,
        messagesList: assembled.messagesList,
        breaker: new CircuitBreakerTracker(),
        contextWindowTokens: assembled.contextWindowTokens,
    });
    if (loopRes.stopped) return;
    if (loopRes.abortErrorCode) {
        throw Object.assign(new Error(loopRes.abortReason ?? "Plan aborted"), {
            errorCode: loopRes.abortErrorCode,
        });
    }
    if (loopRes.finished?.kind === "clarification") {
        await finalizeClarificationRequest(deps.db, ctx, loopRes);
        return;
    }
    await finalizePlanApproval(deps.db, ctx, loopRes);
}

interface VerifyCycleResult {
    readonly ok: boolean;
    readonly durationMs: number;
    readonly errorCode?: string;
    readonly errorSummary?: string;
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
    const repairRes = await runModelToolLoop({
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
    });
    return !repairRes.stopped;
}

async function runBuildAndRepairCycle(input: RepairCycleInput): Promise<VerifyCycleResult> {
    const startedAt = Date.now();
    const maxRounds = input.deps.env.AB_MAX_REPAIR_ROUNDS;

    for (let round = 0; round <= maxRounds; round += 1) {
        const verifyRes = await runBuildAndVerify(
            input.deps.sandboxProvider,
            input.toolCtx.sandboxId,
            WORKSPACE_ROOT,
        );
        if (verifyRes.ok) return { ok: true, durationMs: Date.now() - startedAt };
        if (round === maxRounds) {
            return {
                ok: false,
                durationMs: Date.now() - startedAt,
                errorCode: "BUILD_FAILED",
                errorSummary: verifyRes.errorSummary ?? "Build verification failed.",
            };
        }
        const sig = createHash("sha256")
            .update(verifyRes.errorSummary ?? "build-error")
            .digest("hex")
            .slice(0, 16);
        const decision = input.breaker.recordRepairRound([sig]);
        if (decision.decision === "abort") {
            return {
                ok: false,
                durationMs: Date.now() - startedAt,
                errorCode: decision.code ?? "REPAIR_STALLED",
                errorSummary: decision.reason ?? verifyRes.errorSummary,
            };
        }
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
): Promise<void> {
    const collected = await collectSandboxFiles(deps.sandboxProvider, sandboxId, WORKSPACE_ROOT);
    const repoDir = resolveRepoDir(deps.env.AB_DATA_ROOT, ctx.repo.repositoryKey);
    if (!repoDirExists(deps.env.AB_DATA_ROOT, ctx.repo.repositoryKey)) {
        await initBareRepo(repoDir);
    }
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
    if (paused) return;
    await finalizeCommittedCandidate(deps, ctx, prepared.candidateId, summary, "keep_public");
}

async function verifyAndCommitSandboxBuild(
    input: RepairCycleInput & { readonly summary: string },
): Promise<void> {
    const verifyOutcome = await runBuildAndRepairCycle(input);
    if (!verifyOutcome.ok) {
        if (!verifyOutcome.errorCode) return;
        throw Object.assign(new Error(verifyOutcome.errorSummary ?? "Build verification failed"), {
            errorCode: verifyOutcome.errorCode,
        });
    }
    await commitSandboxBuildOutput(
        input.deps,
        input.ctx,
        input.toolCtx.sandboxId,
        input.summary,
        verifyOutcome.durationMs,
    );
}

async function runBuildInSandbox(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    sandboxId: string,
): Promise<void> {
    const assembled = await assembleInitialContext(deps, ctx, "build", "engineer");
    const seed = await loadWorkspaceSeedFiles(deps.env, deps.db, ctx);
    await prepareSandboxWorkspace(
        deps.sandboxProvider,
        sandboxId,
        [...seed, ...assembled.webAssetFiles],
        WORKSPACE_ROOT,
    );
    const toolCtx = buildToolContext(deps, ctx, deps.sandboxProvider, sandboxId, "build");
    const breaker = new CircuitBreakerTracker({ maxRepairRounds: deps.env.AB_MAX_REPAIR_ROUNDS });
    const compactionState: LoopCompactionState = { compactions: 0 };
    const shared = {
        deps,
        ctx,
        gateway,
        toolCtx,
        messagesList: assembled.messagesList,
        breaker,
        contextWindowTokens: assembled.contextWindowTokens,
        compactionState,
    };
    const loopRes = await runModelToolLoop({
        db: deps.db,
        ...shared,
        mode: "build",
        role: "engineer",
        maxTurns: 15,
    });
    if (loopRes.stopped) return;
    if (loopRes.abortErrorCode) {
        throw Object.assign(new Error(loopRes.abortReason ?? "Build loop aborted"), {
            errorCode: loopRes.abortErrorCode,
        });
    }
    if (loopRes.finished?.kind === "clarification") {
        await finalizeClarificationRequest(deps.db, ctx, loopRes);
        return;
    }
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
    const { errorCode, userMessage } = classifyOperationError(error);
    deps.logger.error(
        {
            err: error,
            projectPublicId: ctx.project.publicId,
            operationPublicId: ctx.operation.publicId,
            errorCode,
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
        errorCode,
        userMessage,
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
    const deliveryAns = answered.find(
        (i) => i.kind === "delivery_confirmation" || i.kind === "delivery_approval",
    );
    if (ctx.operation.kind === "build" && deliveryAns) {
        const ready = await findReadyDeliveryCandidate(deps.db, ctx.project.id, ctx.operation.id);
        if (ready) {
            await setOpRunningPhase(deps.db, ctx, "delivering");
            const decision = (deliveryAns.decisionPayload ?? {}) as Record<string, unknown>;
            const visibility =
                decision.deliveryVisibility === "make_private" ? "make_private" : "keep_public";
            const prompt = (deliveryAns.promptPayload ?? {}) as Record<string, unknown>;
            const summary = String(prompt.summary ?? "Build delivery confirmed.");
            await finalizeCommittedCandidate(deps, ctx, ready.id, summary, visibility);
            return true;
        }
    }
    return false;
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
        if (ctx.operation.kind === "plan") {
            await runPlanOperation(deps, ctx, gateway);
        } else {
            await runBuildOperation(deps, ctx, gateway);
        }
    } catch (error) {
        await handleOperationFailure(deps, ctx, error);
    }
}
