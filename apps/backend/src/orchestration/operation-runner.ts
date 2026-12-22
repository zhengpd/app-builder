import { createHash } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import type { Logger } from "pino";
import type { OperationStatus } from "@app-builder/contracts";
import {
    ModelGateway,
    ProviderRequestError,
    type UnifiedMessage,
} from "../agents/model-gateway.js";
import { CircuitBreakerTracker } from "../agents/runtime-engine.js";
import type { BackendEnv } from "../config/env.js";
import { appendOperationEvent } from "../domains/operations/operation-service.js";
import { isTerminalOperationStatus } from "../domains/operations/state-machine.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import { messages } from "../infrastructure/db/schema/index.js";
import { commitFilesToRef, initBareRepo } from "../infrastructure/git/bare-repo-manager.js";
import { repoDirExists, resolveRepoDir } from "../infrastructure/git/repo-paths.js";
import {
    InMemorySandboxProvider,
    type SandboxProvider,
} from "../infrastructure/sandbox/sandbox-provider.js";
import {
    collectSandboxFiles,
    prepareSandboxWorkspace,
    runBuildAndVerify,
} from "./build-verifier.js";
import {
    buildInitialMessages,
    loadOperationContext,
    loadWorkspaceSeedFiles,
    runModelToolLoop,
    type LoadedOpContext,
    type LoopRunResult,
} from "./operation-loop.js";
import {
    appendAssistantMessage,
    commitVerifiedBuildToVersion,
    createDefaultModelGateway,
    transitionOperationStatus,
} from "./orchestration-helpers.js";
import {
    DEFAULT_LOCKED_PATHS,
    persistPlanApprovalRecords,
    type ToolExecutionContext,
} from "./tool-executor.js";

export interface OperationRunnerDeps {
    readonly env: BackendEnv;
    readonly db: AppDatabase;
    readonly logger: Logger;
    readonly sandboxProvider: SandboxProvider;
    readonly modelGateway?: ModelGateway;
}

const SKIP_STATUSES = new Set<string>(["paused", "waiting_for_user", "cancelling"]);
const WORKSPACE_ROOT = "/workspace";

async function emitPlanInteractionRequested(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    persisted: { interactionId: string; planArtifactId?: string },
    summary: string,
    criteria: readonly string[],
): Promise<void> {
    await deps.db.transaction(async (tx) => {
        await appendOperationEvent(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            eventType: "interaction.requested",
            visibility: "user",
            payload: {
                operationId: ctx.operation.publicId,
                interactionId: persisted.interactionId,
                kind: "plan_approval",
                blockingScope: "operation",
                status: "pending",
                promptPayload: {
                    summary,
                    acceptanceCriteria: criteria,
                    artifactId: persisted.planArtifactId,
                },
            },
        });
    });
}

async function finalizePlanApproval(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    loopRes: LoopRunResult,
): Promise<void> {
    const summary = loopRes.finished?.summary || loopRes.finalText || "Plan ready for your review.";
    const criteria = loopRes.finished?.acceptanceCriteria ?? [];
    const persisted = loopRes.finished?.interactionId
        ? {
              interactionId: loopRes.finished.interactionId,
              planArtifactId: loopRes.finished.planArtifactId,
          }
        : await persistPlanApprovalRecords(deps.db, {
              projectId: ctx.project.id,
              operationId: ctx.operation.id,
              summary,
              acceptanceCriteria: criteria,
          });
    await appendAssistantMessage(deps.db, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        conversationId: ctx.conversation.id,
        conversationPublicId: ctx.conversation.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        type: "plan_card",
        content: summary,
        metadata: { ...persisted, acceptanceCriteria: criteria },
    });
    await emitPlanInteractionRequested(deps, ctx, persisted, summary, criteria);
    await transitionOperationStatus(deps.db, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        kind: ctx.operation.kind,
        status: "waiting_for_user",
        phase: "planning",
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
    history: readonly { role: string; content: string }[],
): Promise<void> {
    await transitionOperationStatus(deps.db, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        kind: ctx.operation.kind,
        status: "running",
        phase: "planning",
        markStarted: !ctx.operation.startedAt,
    });
    const memProvider = new InMemorySandboxProvider();
    const sbx = await memProvider.provision({
        name: `plan-${ctx.operation.publicId}`,
        kind: "build",
        image: deps.env.AB_SANDBOX_IMAGE,
    });
    const seed = await loadWorkspaceSeedFiles(deps.env, deps.db, ctx);
    await prepareSandboxWorkspace(memProvider, sbx.id, seed, WORKSPACE_ROOT);
    const loopRes = await runModelToolLoop({
        db: deps.db,
        ctx,
        gateway,
        toolCtx: buildToolContext(deps, ctx, memProvider, sbx.id, "plan"),
        mode: "plan",
        role: "product_manager",
        maxTurns: 8,
        messagesList: buildInitialMessages(ctx, "plan", "product_manager", history),
        breaker: new CircuitBreakerTracker(),
    });
    if (loopRes.stopped) return;
    if (loopRes.abortErrorCode) {
        throw Object.assign(new Error(loopRes.abortReason ?? "Plan aborted"), {
            errorCode: loopRes.abortErrorCode,
        });
    }
    await finalizePlanApproval(deps, ctx, loopRes);
}

interface VerifyCycleResult {
    readonly ok: boolean;
    readonly durationMs: number;
    readonly errorCode?: string;
    readonly errorSummary?: string;
}

async function executeRepairRound(input: {
    readonly deps: OperationRunnerDeps;
    readonly ctx: LoadedOpContext;
    readonly gateway: ModelGateway;
    readonly toolCtx: ToolExecutionContext;
    readonly messagesList: UnifiedMessage[];
    readonly breaker: CircuitBreakerTracker;
    readonly round: number;
    readonly maxRounds: number;
    readonly errorLogs: string;
}): Promise<boolean> {
    await transitionOperationStatus(input.deps.db, {
        projectId: input.ctx.project.id,
        projectPublicId: input.ctx.project.publicId,
        operationId: input.ctx.operation.id,
        operationPublicId: input.ctx.operation.publicId,
        kind: input.ctx.operation.kind,
        status: "running",
        phase: "repairing",
    });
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
    });
    return !repairRes.stopped;
}

async function runBuildAndRepairCycle(input: {
    readonly deps: OperationRunnerDeps;
    readonly ctx: LoadedOpContext;
    readonly gateway: ModelGateway;
    readonly toolCtx: ToolExecutionContext;
    readonly messagesList: UnifiedMessage[];
    readonly breaker: CircuitBreakerTracker;
}): Promise<VerifyCycleResult> {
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
    const committed = await commitVerifiedBuildToVersion(deps.db, {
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

async function runBuildInSandbox(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    sandboxId: string,
    history: readonly { role: string; content: string }[],
): Promise<void> {
    const seed = await loadWorkspaceSeedFiles(deps.env, deps.db, ctx);
    await prepareSandboxWorkspace(deps.sandboxProvider, sandboxId, seed, WORKSPACE_ROOT);
    const toolCtx = buildToolContext(deps, ctx, deps.sandboxProvider, sandboxId, "build");
    const messagesList = buildInitialMessages(ctx, "build", "engineer", history);
    const breaker = new CircuitBreakerTracker({ maxRepairRounds: deps.env.AB_MAX_REPAIR_ROUNDS });
    const loopRes = await runModelToolLoop({
        db: deps.db,
        ctx,
        gateway,
        toolCtx,
        mode: "build",
        role: "engineer",
        maxTurns: 15,
        messagesList,
        breaker,
    });
    if (loopRes.stopped) return;
    if (loopRes.abortErrorCode) {
        throw Object.assign(new Error(loopRes.abortReason ?? "Build loop aborted"), {
            errorCode: loopRes.abortErrorCode,
        });
    }
    const verifyOutcome = await runBuildAndRepairCycle({
        deps,
        ctx,
        gateway,
        toolCtx,
        messagesList,
        breaker,
    });
    if (!verifyOutcome.ok) {
        if (!verifyOutcome.errorCode) return;
        throw Object.assign(new Error(verifyOutcome.errorSummary ?? "Build verification failed"), {
            errorCode: verifyOutcome.errorCode,
        });
    }
    const summary = loopRes.finished?.summary || loopRes.finalText || "Build succeeded.";
    await commitSandboxBuildOutput(deps, ctx, sandboxId, summary, verifyOutcome.durationMs);
}

async function runBuildOperation(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    history: readonly { role: string; content: string }[],
): Promise<void> {
    await transitionOperationStatus(deps.db, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        kind: ctx.operation.kind,
        status: "running",
        phase: "building",
        markStarted: !ctx.operation.startedAt,
    });
    const sandbox = await deps.sandboxProvider.provision({
        name: `build-${ctx.operation.publicId}`,
        kind: "build",
        image: deps.env.AB_SANDBOX_IMAGE,
        workingDir: WORKSPACE_ROOT,
        labels: { projectId: ctx.project.publicId, operationId: ctx.operation.publicId },
    });
    try {
        await runBuildInSandbox(deps, ctx, gateway, sandbox.id, history);
    } finally {
        await deps.sandboxProvider.terminate(sandbox.id).catch((err) => {
            deps.logger.warn({ err, sandboxId: sandbox.id }, "Failed to terminate build sandbox");
        });
    }
}

function classifyOperationError(error: unknown): { errorCode: string; userMessage: string } {
    if (error instanceof ProviderRequestError) {
        return {
            errorCode: error.operationErrorCode ?? "MODEL_UNAVAILABLE",
            userMessage: `Model service unavailable: ${error.message}`,
        };
    }
    const msg = error instanceof Error ? error.message : String(error);
    if (error && typeof error === "object" && "errorCode" in error) {
        return { errorCode: String((error as { errorCode: unknown }).errorCode), userMessage: msg };
    }
    return { errorCode: "INTERNAL_ERROR", userMessage: `Operation failed: ${msg}` };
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
    await transitionOperationStatus(deps.db, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        kind: ctx.operation.kind,
        status: "failed",
        phase: null,
        errorCode,
        markFinished: true,
    });
    await appendAssistantMessage(deps.db, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        conversationId: ctx.conversation.id,
        conversationPublicId: ctx.conversation.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        type: "error_notice",
        content: userMessage,
        metadata: { errorCode },
    });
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

    const recentMessages = await deps.db
        .select({ role: messages.role, content: messages.content })
        .from(messages)
        .where(eq(messages.conversationId, ctx.conversation.id))
        .orderBy(desc(messages.sequence))
        .limit(20);
    const history = recentMessages.reverse();
    const gateway = deps.modelGateway ?? createDefaultModelGateway(deps.env);

    try {
        if (ctx.operation.kind === "plan") {
            await runPlanOperation(deps, ctx, gateway, history);
        } else {
            await runBuildOperation(deps, ctx, gateway, history);
        }
    } catch (error) {
        await handleOperationFailure(deps, ctx, error);
    }
}
