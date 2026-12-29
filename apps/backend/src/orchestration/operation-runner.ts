import { and, eq } from "drizzle-orm";
import { projectOperations } from "../infrastructure/db/schema/index.js";
import type { Logger } from "pino";
import { nanoid } from "nanoid";
import type { OperationPhase, OperationStatus } from "@app-builder/contracts";
import { ModelGateway, type UnifiedMessage } from "../agents/model-gateway.js";
import type { ImageGateway } from "../agents/image-gateway.js";
import { runDesignPreviewOperation } from "./design-preview-runner.js";
import { CircuitBreakerTracker } from "../agents/runtime-engine.js";
import type { BackendEnv } from "../config/env.js";
import { AppError } from "../domains/errors.js";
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
import { budgetedSandbox } from "./budgeted-sandbox.js";
import { armRunDeadline, currentRunBudget, newRunBudget } from "./run-budget.js";
import { ensureRunBudgetAllowsUnconfirmedWork } from "./run-budget-guards.js";
import {
    handleRepairCycleError,
    recordInconclusiveBudgetAbort,
    asRunBudgetAbort,
} from "./repair-cycle-errors.js";
export { enrichRepairFailureWithFirstVerify } from "./repair-cycle-errors.js";
import { evaluateRepairAbort, recordFailedBuildVerification } from "./verification-recorder.js";
import {
    closeTerminalInFlightModelRequests,
    closeUnresolvedToolsIfTerminal,
} from "./expired-execution-recovery.js";
import { isOperationControlInterrupt } from "./operation-control-channel.js";
import {
    registerOperationControlTarget,
    unregisterOperationControlTarget,
} from "./operation-control-listener.js";
import { headTailSummary } from "./failure-log-summary.js";
import {
    claimOperationWorker,
    ExecutionLeaseLost,
    releaseOperationWorker,
    renewOperationLease,
} from "./execution-fence.js";
import {
    loadRecoveredContextMessages,
    loadRecoveredContextNotes,
    loadUnjournaledMergedSteerTexts,
} from "./context-epoch.js";
import {
    appendDynamicTailHints,
    assembleInitialContext,
    buildWorkspaceResumeMessages,
    type LoopCompactionState,
} from "./context-assembly.js";
import {
    checkAndPauseForDeliveryApproval,
    deliveryApprovalMatchesCandidate,
    finalizePlanApproval,
    findReadyDeliveryCandidate,
    handoffApprovedPlanToBuild,
    loadAnsweredInteractions,
    recordPostCommitArtifacts,
} from "./delivery-approval-helper.js";
import {
    checkOperationControlState,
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
    runTrackedRoleTask,
} from "./role-orchestrator.js";
import {
    loadWorkspaceCheckpoint,
    releaseFinishedWorkspaceCheckpoints,
    saveWorkspaceCheckpoint,
} from "./workspace-checkpoint.js";
import type { ModelRequestCeilings } from "./model-attempt-ledger.js";
import { redactSensitiveToolText } from "./tool-executor.js";
import type { ToolExecutionContext } from "./tool-executor.js";
import { prepareRuntimeIntent, type RuntimeIntent } from "./intent/runtime.js";
import { isPendingInstructionConflict } from "../domains/delivery/delivery-gate-service.js";
import {
    intentRoleContext,
    intentRoleSummary,
    intentRouteContext,
} from "./intent/runtime-prompts.js";
import { verifyIntentScope } from "./intent/verification.js";
import { runBehaviorAcceptance, shouldRunBehaviorAcceptance } from "./intent/acceptance.js";
import type { SandboxFileEntry } from "../infrastructure/sandbox/sandbox-provider.js";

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
    readonly imageGateway?: ImageGateway;
    readonly rawSandboxProvider?: SandboxProvider;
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
    expectedStatus: OperationStatus = "running",
): Promise<boolean> {
    return transitionOperationStatus(db, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        kind: ctx.operation.kind,
        status: "running",
        phase,
        markStarted,
        expectedStatus,
        expectedWorkerId: ctx.workerId,
    });
}

async function assemblePlanWithBriefs(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    intent: RuntimeIntent,
): Promise<{
    intent: RuntimeIntent;
    assembled: Awaited<ReturnType<typeof assembleInitialContext>>;
} | null> {
    let activeIntent = intent;
    while (true) {
        const before = ctx.operation.inputRevision;
        const assembled = await assembleInitialContext(
            deps,
            ctx,
            "plan",
            "product_manager",
            activeIntent.ir,
            activeIntent.visualEditRef,
        );
        await maybeAppendArchitectBrief(
            deps.db,
            ctx,
            gateway,
            assembled.messagesList,
            modelRequestCeilings(deps.env),
            activeIntent,
        );
        const control = await checkOperationControlState(deps.db, ctx);
        if (control.stopped) return null;
        if (ctx.operation.inputRevision === before && !control.steerMessages.length) {
            return { intent: activeIntent, assembled };
        }
        const next = await prepareRuntimeIntent({
            db: deps.db,
            ctx,
            env: deps.env,
            gateway,
            logger: deps.logger,
            requestCeilings: modelRequestCeilings(deps.env),
        });
        if (!next) return null;
        activeIntent = next;
    }
}

async function runPlanOperation(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    intent: RuntimeIntent,
): Promise<void> {
    if (!(await setOpRunningPhase(deps.db, ctx, "planning"))) return;
    const memory = new InMemorySandboxProvider();
    const budget = currentRunBudget(ctx.operation.budgetSnapshot);
    const memProvider =
        budget && ctx.runSignal ? budgetedSandbox(memory, budget, ctx.runSignal) : memory;
    const sbx = await memProvider.provision({
        name: `plan-${ctx.operation.publicId}`,
        kind: "build",
        image: deps.env.AB_SANDBOX_IMAGE,
    });
    const seed = await loadWorkspaceSeedFiles(deps.env, deps.db, ctx);
    await prepareSandboxWorkspace(memProvider, sbx.id, seed, WORKSPACE_ROOT);
    const session = await assemblePlanWithBriefs(deps, ctx, gateway, intent);
    if (!session) return;
    const { assembled, intent: activeIntent } = session;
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
                objectStore: deps.objectStore,
            }),
            mode: "plan",
            role: "product_manager",
            additionalSystemContext: intentRoleContext(activeIntent, "product_manager"),
            maxTurns: currentRunBudget(ctx.operation.budgetSnapshot)
                ? undefined
                : deps.env.AB_PLAN_MAX_MODEL_TURNS,
            requestCeilings: modelRequestCeilings(deps.env),
            includeMemoryQuery: assembled.enableMemoryQuery,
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
    readonly summary?: string;
    readonly verifyResult?: BuildVerifyResult;
}

interface RepairCycleInput {
    readonly acceptanceScript?: string;
    readonly summary?: string;
    readonly intent: RuntimeIntent;
    readonly baseFiles: readonly SandboxFileEntry[];
    readonly unrecognizedPreviewConfigs?: readonly string[];
    readonly deps: OperationRunnerDeps;
    readonly ctx: LoadedOpContext;
    readonly gateway: ModelGateway;
    readonly toolCtx: ToolExecutionContext;
    readonly messagesList: UnifiedMessage[];
    readonly breaker: CircuitBreakerTracker;
    readonly contextWindowTokens: number;
    readonly includeMemoryQuery?: boolean;
    readonly compactionState: LoopCompactionState;
    readonly saveWorkspace: (executionId: bigint) => Promise<void>;
}

type RepairLoopParams = Parameters<typeof runTrackedRoleLoop>[1];

function repairLoopParams(input: RepairCycleInput & { readonly round: number }): RepairLoopParams {
    return {
        db: input.deps.db,
        ctx: input.ctx,
        gateway: input.gateway,
        toolCtx: input.toolCtx,
        mode: "build",
        role: "engineer",
        maxTurns: currentRunBudget(input.ctx.operation.budgetSnapshot)
            ? undefined
            : input.deps.env.AB_REPAIR_MAX_MODEL_TURNS,
        requestCeilings: modelRequestCeilings(input.deps.env),
        persistentSystemContext: intentRouteContext(input.intent, "engineer"),
        additionalSystemContext: intentRoleSummary(input.intent),
        messagesList: input.messagesList,
        breaker: input.breaker,
        contextWindowTokens: input.contextWindowTokens,
        includeMemoryQuery: input.includeMemoryQuery,
        compactionState: input.compactionState,
        saveWorkspace: input.saveWorkspace,
    };
}

async function executeRepairRound(
    input: RepairCycleInput & {
        readonly round: number;
        readonly maxRounds: number;
        readonly errorLogs: string;
    },
): Promise<{ summary: string; acceptanceScript?: string } | undefined> {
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
        repairLoopParams(input),
    );
    if (
        await checkLoopHaltedOrClarified(input.deps.db, input.ctx, repairRes, "Repair loop aborted")
    ) {
        return undefined;
    }
    const finished = repairRes.finished?.kind === "build" ? repairRes.finished : undefined;
    await ensureRunBudgetAllowsUnconfirmedWork(input.deps.db, input.ctx, Boolean(finished));
    return finished
        ? {
              summary: finished.summary,
              ...(finished.acceptanceScript ? { acceptanceScript: finished.acceptanceScript } : {}),
          }
        : undefined;
}

function modelRequestCeilings(env: BackendEnv): ModelRequestCeilings {
    return { plan: env.AB_RUN_MAX_MODEL_REQUESTS_PLAN, build: env.AB_RUN_MAX_MODEL_REQUESTS_BUILD };
}

function buildCycleFailureSummary(
    verifyRes: BuildVerifyResult,
    firstFailureLogs: string | undefined,
    unrecognizedConfigs: readonly string[] | undefined,
): { errorSummary: string; verifyResult: BuildVerifyResult } {
    const baseSummary = headTailSummary(
        verifyRes.errorSummary ?? "Build verification failed.",
        450,
        150,
        verifyRes.errorSummary ?? "Build verification failed.",
    );
    const extras = [
        firstFailureLogs
            ? `First QA failure: ${redactSensitiveToolText(firstFailureLogs).replace(/\s+/g, " ").slice(0, 200)}`
            : "",
        unrecognizedConfigs?.length
            ? `Unrecognized legacy preview config left unchanged: ${unrecognizedConfigs.join(", ")}`
            : "",
    ].filter(Boolean);
    const errorSummary = [baseSummary, ...extras].join(" | ").slice(0, 950);
    return { errorSummary, verifyResult: { ...verifyRes, errorSummary } };
}

async function recordCycleBudgetException(
    input: RepairCycleInput,
    state: {
        startedAt: number;
        inQaStep: boolean;
        latestFailure?: BuildVerifyResult;
        firstFailureLogs?: string;
        failure: unknown;
    },
): Promise<never> {
    const abort = asRunBudgetAbort(state.failure, input.ctx.runSignal);
    if (!abort) throw state.failure;
    if (state.inQaStep || !state.latestFailure) {
        await recordInconclusiveBudgetAbort({
            db: input.deps.db,
            logger: input.deps.logger,
            ctx: input.ctx,
            imageDigest: input.deps.env.AB_SANDBOX_IMAGE,
            error: abort,
            startedAt: state.startedAt,
            firstFailureLogs: state.firstFailureLogs,
        });
    } else {
        await handleRepairCycleError({
            db: input.deps.db,
            logger: input.deps.logger,
            ctx: input.ctx,
            imageDigest: input.deps.env.AB_SANDBOX_IMAGE,
            verifyResult: state.latestFailure,
            startedAt: state.startedAt,
            firstFailureLogs: state.firstFailureLogs,
            error: abort,
        });
    }
    throw abort;
}

async function runBuildAndRepairCycle(input: RepairCycleInput): Promise<VerifyCycleResult> {
    const startedAt = Date.now();
    const maxRounds =
        currentRunBudget(input.ctx.operation.budgetSnapshot)?.repair_limit ??
        input.deps.env.AB_MAX_REPAIR_ROUNDS;
    let firstFailureLogs: string | undefined;
    let latestFailure: BuildVerifyResult | undefined;
    let inQaStep = false;
    let currentScript = input.acceptanceScript;
    let currentSummary = input.summary ?? "Build succeeded.";

    try {
        for (let round = 0; round <= maxRounds; round += 1) {
            input.ctx.runSignal?.throwIfAborted();
            await setOpRunningPhase(input.deps.db, input.ctx, "verifying");
            inQaStep = true;
            const verifyRes = await runQaVerifyStep({
                db: input.deps.db,
                ctx: input.ctx,
                sandboxProvider: input.deps.sandboxProvider,
                sandboxId: input.toolCtx.sandboxId,
                workspaceRoot: WORKSPACE_ROOT,
                round,
                intent: input.intent,
                verifyScope: () =>
                    verifyIntentScope({
                        intent: input.intent,
                        baseFiles: input.baseFiles,
                        provider: input.deps.sandboxProvider,
                        sandboxId: input.toolCtx.sandboxId,
                        workspaceRoot: WORKSPACE_ROOT,
                    }),
                runAcceptance: shouldRunBehaviorAcceptance(input.intent)
                    ? () =>
                          runBehaviorAcceptance({
                              provider: input.deps.sandboxProvider,
                              sandboxId: input.toolCtx.sandboxId,
                              workspaceRoot: WORKSPACE_ROOT,
                              ...(currentScript ? { customScript: currentScript } : {}),
                          })
                    : undefined,
            });
            inQaStep = false;
            input.ctx.runSignal?.throwIfAborted();
            const durationMs = Date.now() - startedAt;
            if (verifyRes.ok)
                return { ok: true, durationMs, summary: currentSummary, verifyResult: verifyRes };
            if (verifyRes.platformFailure || round === maxRounds) {
                const formatted = buildCycleFailureSummary(
                    verifyRes,
                    firstFailureLogs,
                    input.unrecognizedPreviewConfigs,
                );
                return {
                    ok: false,
                    durationMs,
                    errorCode: verifyRes.platformFailure
                        ? "PLATFORM_INSTRUMENTATION_FAILED"
                        : "REPAIR_BUDGET_EXHAUSTED",
                    ...formatted,
                };
            }
            const aborted =
                round > 0 ? evaluateRepairAbort(input.breaker, verifyRes, durationMs) : null;
            if (aborted) return aborted;
            latestFailure = verifyRes;
            firstFailureLogs ??= verifyRes.errorSummary ?? verifyRes.buildLogs;
            const repaired = await executeRepairRound({
                ...input,
                round,
                maxRounds,
                errorLogs: verifyRes.errorSummary ?? verifyRes.buildLogs,
            });
            if (!repaired) return { ok: false, durationMs: Date.now() - startedAt };
            currentSummary = repaired.summary || currentSummary;
            if (repaired.acceptanceScript) currentScript = repaired.acceptanceScript;
        }
    } catch (error) {
        return recordCycleBudgetException(input, {
            startedAt,
            inQaStep,
            latestFailure,
            firstFailureLogs,
            failure: error,
        });
    }
    return { ok: false, durationMs: Date.now() - startedAt, errorCode: "BUILD_FAILED" };
}

async function finalizeCommittedCandidate(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    candidateId: bigint,
    summary: string,
    deliveryVisibility: "keep_public" | "make_private",
    ownerExecutionId: bigint,
): Promise<void> {
    ctx.runSignal?.throwIfAborted();
    const committed = await commitDeliveryCandidate(deps.db, {
        projectId: ctx.project.id,
        operationId: ctx.operation.id,
        candidateId,
        summary,
        runtimeManifest: buildDefaultRuntimeManifest(),
        deliveryVisibility,
        expectedExecutionId: ownerExecutionId,
        signal: ctx.runSignal,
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
        content: summary,
        metadata: { versionId: committed.versionId, versionNumber: committed.versionNumber },
    });
}

async function commitDeliveredCandidate(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    candidateId: bigint,
    summary: string,
    deliveryVisibility: "keep_public" | "make_private",
): Promise<void> {
    await runTrackedRoleTask(
        deps.db,
        ctx,
        {
            role: "qa_engineer",
            kind: "deliver",
            title: "Commit Verified Build",
            goal: "Commit the verified delivery candidate.",
        },
        async (handles) => {
            if (handles.executionId === undefined) {
                throw new Error("Could not initialize the delivery execution.");
            }
            await finalizeCommittedCandidate(
                deps,
                ctx,
                candidateId,
                summary,
                deliveryVisibility,
                handles.executionId,
            );
        },
    );
}

async function commitSandboxBuildOutput(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    sandboxId: string,
    summary: string,
    durationMs: number,
    verifyResult?: BuildVerifyResult,
    ownerExecutionId?: bigint,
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
        if (ownerExecutionId === undefined) {
            throw new Error("A delivery execution is required before committing the build.");
        }
        await finalizeCommittedCandidate(
            deps,
            ctx,
            prepared.candidateId,
            summary,
            "keep_public",
            ownerExecutionId,
        );
    }
}

async function verifyAndCommitSandboxBuild(
    input: RepairCycleInput & { readonly summary: string },
): Promise<{ readonly steerMessages?: string[] }> {
    const verifyOutcome = await runBuildAndRepairCycle(input);
    if (!verifyOutcome.ok) {
        if (!verifyOutcome.errorCode) return {};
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
    return runTrackedRoleTask(
        input.deps.db,
        input.ctx,
        {
            role: "qa_engineer",
            kind: "deliver",
            title: "Prepare Verified Delivery",
            goal: "Prepare and commit the verified delivery candidate.",
        },
        async (handles) => {
            if (handles.executionId === undefined) {
                throw new Error("Could not initialize the delivery execution.");
            }
            const save = () => input.saveWorkspace(handles.executionId!);
            const control = await checkOperationControlState(input.deps.db, input.ctx, save, {
                taskId: handles.taskId,
                executionId: handles.executionId,
                beforeScopeWait: save,
            });
            if (control.stopped || control.steerMessages.length)
                return { ...control, interrupted: true };
            try {
                await commitSandboxBuildOutput(
                    input.deps,
                    input.ctx,
                    input.toolCtx.sandboxId,
                    verifyOutcome.summary ?? input.summary,
                    verifyOutcome.durationMs,
                    verifyOutcome.verifyResult,
                    handles.executionId,
                );
            } catch (error) {
                if (!isPendingInstructionConflict(error)) throw error;
                const next = await checkOperationControlState(input.deps.db, input.ctx, save, {
                    taskId: handles.taskId,
                    executionId: handles.executionId,
                    beforeScopeWait: save,
                });
                return { ...next, interrupted: true };
            }
            return {};
        },
    );
}

async function withPreQaBudgetEvidence<T>(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    work: () => Promise<T>,
): Promise<T> {
    const startedAt = Date.now();
    try {
        return await work();
    } catch (error) {
        const abort = asRunBudgetAbort(error, ctx.runSignal);
        if (abort) {
            await recordInconclusiveBudgetAbort({
                db: deps.db,
                logger: deps.logger,
                ctx,
                imageDigest: deps.env.AB_SANDBOX_IMAGE,
                error: abort,
                startedAt,
            });
        }
        throw abort ?? error;
    }
}

async function buildRoleBriefs(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    intent: RuntimeIntent,
): Promise<UnifiedMessage[]> {
    if (intent.route === "micro_edit" || !intent.ir?.actions.length) return [];
    const briefs: UnifiedMessage[] = [];
    const ceilings = modelRequestCeilings(deps.env);
    await maybeAppendArchitectBrief(deps.db, ctx, gateway, briefs, ceilings, intent);
    if (!ctx.run.approvedDesignArtifactId) {
        await maybeAppendDesignerBrief(deps.db, ctx, gateway, briefs, false, ceilings, intent);
    }
    return briefs;
}

async function runBuildInSandbox(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    sandboxId: string,
    intent: RuntimeIntent,
    briefMessages: readonly UnifiedMessage[],
): Promise<void> {
    const assembled = await assembleInitialContext(
        deps,
        ctx,
        "build",
        "engineer",
        intent.ir,
        intent.visualEditRef,
    );
    const savedWorkspace = await loadWorkspaceCheckpoint(deps, ctx);
    const baseFiles = await loadWorkspaceSeedFiles(deps.env, deps.db, ctx);
    const seed = savedWorkspace?.files ?? baseFiles;
    let initialMessages = assembled.messagesList;
    if (savedWorkspace) {
        const [recovered, mergedSteerTexts] = await Promise.all([
            loadRecoveredContextMessages(deps.db, ctx),
            loadUnjournaledMergedSteerTexts(deps.db, ctx),
        ]);
        const notes = recovered.length === 0 ? await loadRecoveredContextNotes(deps.db, ctx) : [];
        initialMessages = buildWorkspaceResumeMessages({
            systemMessages: assembled.messagesList.filter((message) => message.role === "system"),
            baseNonSystem: assembled.baseMessages.filter((message) => message.role !== "system"),
            recovered,
            notes,
            dynamicTailHints: assembled.dynamicTailHints,
            supplementalMessages: briefMessages,
            mergedSteerTexts,
        });
    } else {
        initialMessages = appendDynamicTailHints(
            [...assembled.baseMessages, ...briefMessages],
            assembled.dynamicTailHints,
        );
    }
    const unrecognizedPreviewConfigs = await withPreQaBudgetEvidence(deps, ctx, () =>
        prepareSandboxWorkspace(
            deps.sandboxProvider,
            sandboxId,
            savedWorkspace ? seed : [...seed, ...assembled.webAssetFiles],
            WORKSPACE_ROOT,
        ),
    );
    if (unrecognizedPreviewConfigs.length > 0) {
        deps.logger.warn(
            { operation_id: ctx.operation.publicId, paths: unrecognizedPreviewConfigs },
            "Unrecognized legacy Visual Edit config left unchanged",
        );
    }
    const shared: RepairCycleInput = {
        unrecognizedPreviewConfigs,
        intent,
        baseFiles,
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
            objectStore: deps.objectStore,
        }),
        messagesList: initialMessages,
        breaker: new CircuitBreakerTracker({ maxRepairRounds: deps.env.AB_MAX_REPAIR_ROUNDS }),
        contextWindowTokens: assembled.contextWindowTokens,
        includeMemoryQuery: assembled.enableMemoryQuery,
        compactionState: { compactions: 0 },
        saveWorkspace: (executionId) =>
            saveWorkspaceCheckpoint(
                deps,
                ctx,
                {
                    provider: deps.rawSandboxProvider ?? deps.sandboxProvider,
                    id: sandboxId,
                    root: WORKSPACE_ROOT,
                },
                executionId,
            ),
    };
    await runEngineerAndDelivery(shared);
}

async function runEngineerModelLoop(shared: RepairCycleInput, intent: RuntimeIntent) {
    const { deps, ctx } = shared;
    return withPreQaBudgetEvidence(deps, ctx, async () => {
        const res = await runTrackedRoleLoop(
            {
                role: "engineer",
                kind: "implement",
                title:
                    intent.route === "micro_edit"
                        ? "Implement Targeted Edit"
                        : "Implement Application Changes",
                goal: ctx.userPrompt,
            },
            {
                db: deps.db,
                ...shared,
                mode: "build",
                role: "engineer",
                persistentSystemContext: intentRouteContext(intent, "engineer"),
                additionalSystemContext: intentRoleSummary(intent),
                maxTurns: currentRunBudget(ctx.operation.budgetSnapshot)
                    ? undefined
                    : deps.env.AB_BUILD_MAX_MODEL_TURNS,
                requestCeilings: modelRequestCeilings(deps.env),
            },
        );
        if (await checkLoopHaltedOrClarified(deps.db, ctx, res, "Build loop aborted")) return null;
        await ensureRunBudgetAllowsUnconfirmedWork(deps.db, ctx, res.finished?.kind === "build");
        return res;
    });
}

async function refreshIntentAfterSteer(shared: RepairCycleInput, texts: readonly string[]) {
    const { deps, ctx } = shared;
    for (const text of texts) {
        shared.messagesList.push({ role: "user", content: [{ type: "text", text }] });
    }
    return prepareRuntimeIntent({
        db: deps.db,
        ctx,
        env: deps.env,
        logger: deps.logger,
        gateway: shared.gateway,
        requestCeilings: modelRequestCeilings(deps.env),
    });
}

async function runEngineerAndDelivery(shared: RepairCycleInput): Promise<void> {
    let activeIntent = shared.intent;
    while (true) {
        const loopRes = await runEngineerModelLoop(shared, activeIntent);
        if (!loopRes) return;
        if (loopRes.finished?.kind !== "build") {
            throw Object.assign(
                new Error("Engineer loop ended without confirming build completion."),
                {
                    errorCode: "BUILD_FAILED",
                },
            );
        }
        const outcome = await verifyAndCommitSandboxBuild({
            ...shared,
            intent: activeIntent,
            summary: loopRes.finished.summary || loopRes.finalText || "Build succeeded.",
            acceptanceScript: loopRes.finished.acceptanceScript,
        });
        if (!outcome.steerMessages?.length) return;
        const refreshed = await refreshIntentAfterSteer(shared, outcome.steerMessages);
        if (!refreshed) return;
        activeIntent = refreshed;
    }
}

async function prepareBriefsWithFreshIntent(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    intent: RuntimeIntent,
): Promise<{ intent: RuntimeIntent; briefs: UnifiedMessage[] } | null> {
    let activeIntent = intent;
    while (true) {
        const before = ctx.operation.inputRevision;
        const briefs = await buildRoleBriefs(deps, ctx, gateway, activeIntent);
        const control = await checkOperationControlState(deps.db, ctx);
        if (control.stopped) return null;
        if (ctx.operation.inputRevision === before && !control.steerMessages.length) {
            return { intent: activeIntent, briefs };
        }
        const next = await prepareRuntimeIntent({
            db: deps.db,
            ctx,
            env: deps.env,
            gateway,
            logger: deps.logger,
            requestCeilings: modelRequestCeilings(deps.env),
        });
        if (!next) return null;
        activeIntent = next;
    }
}

async function runBuildOperation(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    intent: RuntimeIntent,
): Promise<void> {
    if (!(await setOpRunningPhase(deps.db, ctx, "building"))) return;
    const prepared = await prepareBriefsWithFreshIntent(deps, ctx, gateway, intent);
    if (!prepared) return;
    const { briefs, intent: activeIntent } = prepared;
    ctx.runSignal?.throwIfAborted();
    const sandbox = await deps.sandboxProvider.provision({
        name: `build-${ctx.operation.publicId}`,
        kind: "build",
        image: deps.env.AB_SANDBOX_IMAGE,
        workingDir: WORKSPACE_ROOT,
        command: ["sh", "-c", "trap 'exit 0' TERM INT; while true; do sleep 60; done"],
        labels: { projectId: ctx.project.publicId, operationId: ctx.operation.publicId },
    });
    try {
        await runBuildInSandbox(deps, ctx, gateway, sandbox.id, activeIntent, briefs);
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
            ...(error instanceof AppError && error.code === "BUDGET_EXCEEDED"
                ? { budget: error.details }
                : {}),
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
        budgetDiagnostic:
            error instanceof AppError && error.code === "BUDGET_EXCEEDED"
                ? error.details
                : undefined,
        expectedWorkerId: ctx.workerId,
    });
}

async function tryHandleInteractionResume(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
): Promise<boolean> {
    if (ctx.operation.status !== "preparing") {
        return tryHandleSettledInteractionResume(deps, ctx);
    }
    let lastConflict: unknown;
    for (let attempt = 0; attempt < 8; attempt += 1) {
        ctx.runSignal?.throwIfAborted();
        const control = await checkOperationControlState(deps.db, ctx);
        if (control.stopped) return true;
        if (control.steerMessages.length > 0) return false;
        try {
            return await tryHandleSettledInteractionResume(deps, ctx);
        } catch (error) {
            if (!isPendingInstructionConflict(error)) throw error;
            lastConflict = error;
        }
    }
    throw lastConflict;
}

async function tryHandleSettledInteractionResume(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
): Promise<boolean> {
    const answered = await loadAnsweredInteractions(deps.db, ctx.operation.id);
    const planApproval = answered.find(
        (item) =>
            item.kind === "plan_approval" &&
            (item.bindingSnapshot as { inputRevision?: unknown } | null)?.inputRevision ===
                ctx.operation.inputRevision,
    );
    if (ctx.operation.kind === "plan" && planApproval) {
        try {
            await handoffApprovedPlanToBuild(deps.db, ctx, planApproval);
            return true;
        } catch (error) {
            if ((error as { errorCode?: string })?.errorCode !== "INTERACTION_EXPIRED") throw error;
            return false;
        }
    }
    if (ctx.operation.kind !== "build") return false;
    const ready = await findReadyDeliveryCandidate(deps.db, ctx.project.id, ctx.operation.id);
    if (!ready) return false;
    const ans = answered.find(
        (item) =>
            (item.kind === "delivery_confirmation" || item.kind === "delivery_approval") &&
            deliveryApprovalMatchesCandidate(item, ready),
    );
    if (!ans) return false;
    const claimed = await setOpRunningPhase(
        deps.db,
        ctx,
        "delivering",
        false,
        ctx.operation.status as OperationStatus,
    );
    if (!claimed) return true;
    const dec = (ans.decisionPayload ?? {}) as Record<string, unknown>;
    const vis = dec.deliveryVisibility === "make_private" ? "make_private" : "keep_public";
    const prompt = (ans.promptPayload ?? {}) as Record<string, unknown>;
    const summary = String(prompt.summary ?? "Build delivery confirmed.");
    await commitDeliveredCandidate(deps, ctx, ready.id, summary, vis);
    return true;
}

async function runClaimedOperation(
    deps: OperationRunnerDeps,
    loaded: LoadedOpContext,
    workerId: string,
    controller: AbortController,
): Promise<void> {
    const [claimed] = await deps.db
        .select()
        .from(projectOperations)
        .where(
            and(
                eq(projectOperations.id, loaded.operation.id),
                eq(projectOperations.workerId, workerId),
            ),
        );
    if (!claimed) throw new ExecutionLeaseLost();
    const budget = currentRunBudget(claimed.budgetSnapshot);
    const clearDeadline = budget ? armRunDeadline(budget, controller) : () => {};
    const ctx: LoadedOpContext = {
        ...loaded,
        operation: claimed,
        workerId,
        runSignal: controller.signal,
    };
    try {
        controller.signal.throwIfAborted();
        const runDeps = budget
            ? {
                  ...deps,
                  sandboxProvider: budgetedSandbox(deps.sandboxProvider, budget, controller.signal),
                  rawSandboxProvider: deps.sandboxProvider,
              }
            : deps;
        if (await tryHandleInteractionResume(runDeps, ctx)) return;
        if (ctx.operation.kind !== "plan" && ctx.operation.kind !== "build") return;
        const started = await setOpRunningPhase(
            deps.db,
            ctx,
            "analyzing",
            !ctx.operation.startedAt,
            ctx.operation.status as OperationStatus,
        );
        if (!started) return;
        const runningCtx = {
            ...ctx,
            operation: { ...ctx.operation, status: "running", phase: "analyzing" },
        };
        const gateway = deps.modelGateway ?? createDefaultModelGateway(deps.env);
        const intent = await prepareRuntimeIntent({
            db: deps.db,
            ctx: runningCtx,
            env: deps.env,
            gateway,
            logger: deps.logger,
            requestCeilings: modelRequestCeilings(deps.env),
        });
        if (!intent) return;
        const effectiveCtx: LoadedOpContext =
            intent.approvedDesignArtifactId !== undefined
                ? {
                      ...runningCtx,
                      run: {
                          ...runningCtx.run,
                          approvedDesignArtifactId: intent.approvedDesignArtifactId,
                      },
                  }
                : runningCtx;
        if (intent.route === "design_preview") {
            await runDesignPreviewOperation(
                runDeps,
                effectiveCtx,
                gateway,
                intent,
                modelRequestCeilings(deps.env),
            );
            return;
        }
        if (ctx.operation.kind === "plan")
            await runPlanOperation(runDeps, effectiveCtx, gateway, intent);
        else await runBuildOperation(runDeps, effectiveCtx, gateway, intent);
    } finally {
        clearDeadline();
    }
}

async function finalizeControlInterrupt(
    deps: OperationRunnerDeps,
    ctx: LoadedOpContext,
): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const [latest] = await deps.db
            .select({ status: projectOperations.status })
            .from(projectOperations)
            .where(eq(projectOperations.id, ctx.operation.id));
        const status = latest?.status;
        if (status !== "pausing" && status !== "cancelling") return;
        try {
            const done = await transitionOperationStatus(deps.db, {
                projectId: ctx.project.id,
                projectPublicId: ctx.project.publicId,
                operationId: ctx.operation.id,
                operationPublicId: ctx.operation.publicId,
                kind: ctx.operation.kind,
                status: status === "pausing" ? "paused" : "cancelled",
                expectedStatus: status,
                expectedWorkerId: ctx.workerId,
                phase: null,
                markFinished: status === "cancelling",
            });
            if (done) return;
        } catch (error) {
            if (error instanceof ExecutionLeaseLost) return;
            throw error;
        }
    }
}

export async function executeAgentOperation(
    deps: OperationRunnerDeps,
    input: { projectPublicId: string; operationPublicId: string },
): Promise<void> {
    const loaded = await loadOperationContext(
        deps.db,
        input.projectPublicId,
        input.operationPublicId,
    );
    if (!loaded) {
        deps.logger.warn(input, "Agent operation context not found; skipping");
        return;
    }
    const status = loaded.operation.status as OperationStatus;
    if (isTerminalOperationStatus(status) || SKIP_STATUSES.has(status) || status === "running")
        return;
    const workerId = nanoid(21);
    const initialBudget = newRunBudget(deps.env, loaded.operation.kind);
    if (!(await claimOperationWorker(deps.db, loaded.operation.id, workerId, initialBudget))) {
        deps.logger.info(
            { operation_id: loaded.operation.publicId },
            "Operation is already claimed; skipping",
        );
        return;
    }
    const controller = new AbortController();
    const ctx: LoadedOpContext = { ...loaded, workerId, runSignal: controller.signal };
    registerOperationControlTarget(loaded.operation.publicId, controller);
    const leaseTimer = setInterval(() => {
        void renewOperationLease(deps.db, loaded.operation.id, workerId)
            .then((renewed) => {
                if (!renewed) controller.abort(new ExecutionLeaseLost());
            })
            .catch(() => {});
    }, 15_000);
    leaseTimer.unref();
    try {
        await runClaimedOperation(deps, ctx, workerId, controller);
    } catch (error) {
        let control =
            isOperationControlInterrupt(error) ||
            (controller.signal.aborted && isOperationControlInterrupt(controller.signal.reason));
        const failure = error instanceof AppError ? error : (controller.signal.reason ?? error);
        const nonLease = !(failure instanceof ExecutionLeaseLost);
        if (!control && nonLease) {
            const [cur] = await deps.db
                .select({ status: projectOperations.status })
                .from(projectOperations)
                .where(eq(projectOperations.id, loaded.operation.id));
            if (cur?.status === "pausing" || cur?.status === "cancelling") control = true;
        }
        if (control) {
            await finalizeControlInterrupt(deps, ctx).catch((err) => {
                deps.logger.warn(
                    { err, operation_id: loaded.operation.publicId },
                    "Failed to finalize interrupted operation control state",
                );
            });
            return;
        }
        if (nonLease) {
            if (
                ctx.operation.kind === "build" &&
                failure instanceof AppError &&
                failure.code === "BUDGET_EXCEEDED"
            ) {
                const budgetReason =
                    typeof failure.details?.reason === "string"
                        ? failure.details.reason
                        : "RUN_COST_LIMIT";
                await recordFailedBuildVerification(deps.db, deps.logger, {
                    ctx,
                    imageDigest: deps.env.AB_SANDBOX_IMAGE,
                    errorCode: failure.code,
                    errorSummary: failure.message,
                    verifyResult: undefined,
                    durationMs: 0,
                    inconclusiveAbort: true,
                    budgetReason,
                });
            }
            await handleOperationFailure(deps, ctx, failure);
        }
    } finally {
        clearInterval(leaseTimer);
        unregisterOperationControlTarget(loaded.operation.publicId, controller);
        await closeUnresolvedToolsIfTerminal(deps.db, loaded.operation.id).catch((err) => {
            deps.logger.warn(
                { err, operation_id: ctx.operation.publicId },
                "Failed to close unresolved tools on terminal operation",
            );
        });
        await closeTerminalInFlightModelRequests(
            deps.db,
            loaded.operation.id,
            loaded.operation.kind,
            workerId,
        ).catch((err) => {
            deps.logger.warn(
                { err, operation_id: ctx.operation.publicId },
                "Failed to close leftover in-flight model requests",
            );
        });
        await releaseOperationWorker(deps.db, loaded.operation.id, workerId).catch((err) => {
            deps.logger.warn(
                { err, operation_id: ctx.operation.publicId },
                "Failed to release operation worker claim",
            );
        });
        if (ctx.operation.kind === "build") {
            await releaseFinishedWorkspaceCheckpoints(deps, ctx).catch(() => {
                deps.logger.warn(
                    { operation_id: ctx.operation.publicId },
                    "Failed to release workspace checkpoint",
                );
            });
        }
    }
}
