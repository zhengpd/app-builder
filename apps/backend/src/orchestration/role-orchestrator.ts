import { and, eq, ne, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { AgentRole, SupportedLocale } from "@app-builder/contracts";
import { AppError } from "../domains/errors.js";
import type { ModelGateway, ModelPurpose, UnifiedMessage } from "../agents/model-gateway.js";
import { assembleAgentPrompt } from "../agents/prompt-assembler.js";
import { appendOperationEvent } from "../domains/operations/operation-service.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    agentExecutions,
    agentSteps,
    agentTasks,
    agentToolCalls,
} from "../infrastructure/db/schema/index.js";
import type { SandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import type { ObjectStore } from "../infrastructure/storage/local-object-store.js";
import { runBuildAndVerify, type BuildVerifyResult } from "./build-verifier.js";
import { finalizeClarificationRequest } from "./delivery-approval-helper.js";
import {
    checkOperationControlState,
    runModelToolLoop,
    type LoadedOpContext,
    type LoopRunResult,
} from "./operation-loop.js";
import { DEFAULT_LOCKED_PATHS, type ToolExecutionContext } from "./tool-executor.js";
import { isOperationControlInterrupt } from "./operation-control-channel.js";
import type { DatabaseExecutor, DatabaseTransaction } from "../infrastructure/db/tx.js";
import {
    assertExecutionFence,
    assertOperationClaim,
    ExecutionLeaseLost,
    renewExecutionLease,
} from "./execution-fence.js";
import { projectOperations } from "../infrastructure/db/schema/index.js";
import { trackModelAttempt, type ModelRequestCeilings } from "./model-attempt-ledger.js";
import type { RuntimeIntent } from "./intent/runtime.js";
import { intentRoleContext, verificationScope } from "./intent/runtime-prompts.js";

export interface RoleTaskSpec {
    readonly role: AgentRole;
    readonly kind: string;
    readonly title: string;
    readonly goal: string;
}

const ARCHITECT_KEYWORDS =
    /数据库|权限|角色|认证|登录|订单|审批|多模块|接口|迁移|schema|auth|permission|role|database|migration|api|order|approval/i;
const DESIGNER_KEYWORDS =
    /界面|布局|样式|风格|主题|视觉|响应式|设计|卡片|配色|ui|layout|style|theme|design|visual|responsive/i;

export function shouldRunArchitect(prompt: string, hasExistingVersion: boolean): boolean {
    if (ARCHITECT_KEYWORDS.test(prompt)) return true;
    return !hasExistingVersion && prompt.trim().length >= 16;
}

export function shouldRunDesigner(
    prompt: string,
    hasExistingVersion: boolean,
    hasStyleReference: boolean,
): boolean {
    if (hasStyleReference || !hasExistingVersion) return true;
    return DESIGNER_KEYWORDS.test(prompt);
}

function detectLocale(text: string): SupportedLocale {
    return /[\u4e00-\u9fff]/.test(text) ? "zh-CN" : "en-US";
}

async function emitStepEvent(
    db: DatabaseExecutor,
    ctx: LoadedOpContext,
    taskPublicId: string,
    spec: RoleTaskSpec,
    status: "running" | "succeeded" | "failed" | "cancelled",
    durationMs?: number,
): Promise<void> {
    const eventType = status === "running" ? "step.started" : "step.completed";
    const payload =
        status === "running"
            ? {
                  operationId: ctx.operation.publicId,
                  taskId: taskPublicId,
                  stepId: taskPublicId,
                  role: spec.role,
                  title: spec.title,
              }
            : {
                  operationId: ctx.operation.publicId,
                  taskId: taskPublicId,
                  stepId: taskPublicId,
                  role: spec.role,
                  status,
                  summary: spec.title,
                  durationMs: durationMs ?? 0,
              };
    await db.transaction(async (tx) => {
        await appendOperationEvent(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            eventType,
            visibility: "user",
            payload,
        });
    });
}

export interface TrackedTaskHandles {
    readonly taskId?: bigint;
    readonly executionId?: bigint;
    readonly stepId?: bigint;
    readonly publicId: string;
    readonly spec: RoleTaskSpec;
    readonly startedAt: number;
}

async function insertExecutionAndStep(
    db: DatabaseExecutor,
    ctx: LoadedOpContext,
    spec: RoleTaskSpec,
    taskId: bigint,
    attemptNumber: number,
    now: Date,
): Promise<{ executionId?: bigint; stepId?: bigint }> {
    const [exec] = await db
        .insert(agentExecutions)
        .values({
            publicId: nanoid(21),
            projectId: ctx.project.id,
            runId: ctx.run.operationId,
            taskId,
            attemptNumber,
            status: "running",
            workerId: ctx.workerId ?? null,
            leaseExpiresAt: new Date(now.getTime() + 60_000),
            heartbeatAt: now,
            modelProfileSnapshot: {},
            roleVersion: `${spec.role}-v1.0.0`,
            toolsetVersion: "toolset-v1.0.0",
            startedAt: now,
        })
        .returning({ id: agentExecutions.id });
    if (!exec) return {};
    const [step] = await db
        .insert(agentSteps)
        .values({
            publicId: nanoid(21),
            operationId: ctx.operation.id,
            taskId,
            executionId: exec.id,
            sequence: 1,
            kind: spec.kind,
            title: spec.title,
            status: "running",
            startedAt: now,
        })
        .returning({ id: agentSteps.id });
    return { executionId: exec.id, stepId: step?.id };
}

export function errorCodeForFailure(error: unknown): string {
    if (error instanceof AppError && typeof error.code === "string") return error.code;
    return typeof (error as { errorCode?: unknown } | null)?.errorCode === "string"
        ? (error as { errorCode: string }).errorCode
        : "INTERNAL_ERROR";
}

async function loadNextTaskAttempt(
    tx: DatabaseExecutor,
    ctx: LoadedOpContext,
    spec: RoleTaskSpec,
): Promise<{ attemptCount: number; maxAttempts: number }> {
    const [prior] = await tx
        .select({
            attemptCount: sql<number>`coalesce(max(${agentTasks.attemptCount}), 0)::int`,
            maxAttempts: sql<number>`coalesce(max(${agentTasks.maxAttempts}), 3)::int`,
        })
        .from(agentTasks)
        .where(
            and(
                eq(agentTasks.runId, ctx.run.operationId),
                eq(agentTasks.kind, spec.kind),
                eq(agentTasks.title, spec.title),
                sql`${agentTasks.status} IN ('pending', 'blocked', 'ready', 'running', 'failed')`,
            ),
        );
    const attemptCount = (prior?.attemptCount ?? 0) + 1;
    const maxAttempts = prior?.maxAttempts ?? 3;
    if (attemptCount > maxAttempts) {
        throw new AppError({
            statusCode: 422,
            code: "BUDGET_EXCEEDED",
            details: { reason: "TASK_ATTEMPT_LIMIT" },
            message: "Task technical attempt budget is exhausted.",
        });
    }
    return { attemptCount, maxAttempts };
}

async function createRoleTaskRows(
    db: AppDatabase,
    ctx: LoadedOpContext,
    spec: RoleTaskSpec,
    publicId: string,
    startedAt: number,
): Promise<TrackedTaskHandles> {
    const now = new Date(startedAt);
    return db.transaction(async (tx) => {
        await assertOperationClaim(tx, ctx.operation.id, ctx.workerId);
        const { attemptCount, maxAttempts } = await loadNextTaskAttempt(tx, ctx, spec);
        const [task] = await tx
            .insert(agentTasks)
            .values({
                publicId,
                projectId: ctx.project.id,
                runId: ctx.run.operationId,
                role: spec.role,
                kind: spec.kind,
                title: spec.title,
                goal: spec.goal.slice(0, 500),
                status: "running",
                inputRevision: ctx.operation.inputRevision,
                attemptCount,
                maxAttempts,
                startedAt: now,
            })
            .returning({ id: agentTasks.id });
        if (!task) return { publicId, spec, startedAt };
        const { executionId, stepId } = await insertExecutionAndStep(
            tx,
            ctx,
            spec,
            task.id,
            attemptCount,
            now,
        );
        if (executionId !== undefined) {
            await tx
                .update(agentTasks)
                .set({ currentExecutionId: executionId })
                .where(eq(agentTasks.id, task.id));
        }
        return { taskId: task.id, executionId, stepId, publicId, spec, startedAt };
    });
}

async function writeRoleTaskOutcome(
    tx: DatabaseTransaction,
    ctx: LoadedOpContext,
    task: TrackedTaskHandles,
    outcome: { status: "succeeded" | "failed"; errorCode?: string },
): Promise<void> {
    const durationMs = Date.now() - task.startedAt;
    const now = new Date();
    const patch = {
        status: outcome.status,
        ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
        finishedAt: now,
        updatedAt: now,
    };
    if (task.executionId !== undefined) {
        await tx.update(agentExecutions).set(patch).where(eq(agentExecutions.id, task.executionId));
    }
    if (task.taskId !== undefined) {
        await tx.update(agentTasks).set(patch).where(eq(agentTasks.id, task.taskId));
    }
    if (task.stepId !== undefined) {
        await tx
            .update(agentSteps)
            .set({ status: outcome.status, durationMs: BigInt(durationMs), finishedAt: now })
            .where(eq(agentSteps.id, task.stepId));
    }
    await emitStepEvent(tx, ctx, task.publicId, task.spec, outcome.status, durationMs);
}

export async function finalizeRoleTaskInTransaction(
    tx: DatabaseTransaction,
    ctx: LoadedOpContext,
    task: TrackedTaskHandles,
): Promise<void> {
    if (task.executionId !== undefined) {
        await assertExecutionFence(tx, ctx.operation.id, task.executionId);
    }
    await writeRoleTaskOutcome(tx, ctx, task, { status: "succeeded" });
}

async function finalizeRoleTask(
    db: AppDatabase,
    ctx: LoadedOpContext,
    task: TrackedTaskHandles,
    outcome: { status: "succeeded" | "failed"; errorCode?: string },
): Promise<void> {
    await db.transaction(async (tx) => {
        await tx
            .select({ id: projectOperations.id })
            .from(projectOperations)
            .where(eq(projectOperations.id, ctx.operation.id))
            .for("update");
        if (task.executionId !== undefined) {
            await assertExecutionFence(tx, ctx.operation.id, task.executionId);
        }
        await writeRoleTaskOutcome(tx, ctx, task, outcome);
    });
}

async function finalizeInterruptedRoleTask(
    db: AppDatabase,
    ctx: LoadedOpContext,
    task: TrackedTaskHandles,
    target: "interrupted" | "cancelled",
): Promise<void> {
    const now = new Date();
    const durationMs = Math.max(0, now.getTime() - task.startedAt);
    await db.transaction(async (tx) => {
        const [op] = await tx
            .select({ workerId: projectOperations.workerId })
            .from(projectOperations)
            .where(eq(projectOperations.id, ctx.operation.id))
            .for("update");
        if (!op || (ctx.workerId !== undefined && op.workerId !== ctx.workerId)) return;
        if (task.executionId !== undefined) {
            await tx
                .update(agentExecutions)
                .set({
                    status: target,
                    ...(target === "interrupted"
                        ? { leaseGeneration: sql`${agentExecutions.leaseGeneration} + 1` }
                        : {}),
                    finishedAt: now,
                    updatedAt: now,
                })
                .where(
                    and(
                        eq(agentExecutions.id, task.executionId),
                        eq(agentExecutions.status, "running"),
                    ),
                );
            await tx
                .update(agentToolCalls)
                .set({ status: "unknown", updatedAt: now })
                .where(
                    and(
                        eq(agentToolCalls.executionId, task.executionId),
                        eq(agentToolCalls.status, "running"),
                        ne(agentToolCalls.sideEffectLevel, "read_only"),
                    ),
                );
        }
        if (task.taskId !== undefined) {
            await tx
                .update(agentTasks)
                .set({ status: "cancelled", finishedAt: now, updatedAt: now })
                .where(and(eq(agentTasks.id, task.taskId), ne(agentTasks.status, "succeeded")));
        }
        if (task.stepId !== undefined) {
            await tx
                .update(agentSteps)
                .set({ status: "cancelled", durationMs: BigInt(durationMs), finishedAt: now })
                .where(and(eq(agentSteps.id, task.stepId), eq(agentSteps.status, "running")));
            await emitStepEvent(tx, ctx, task.publicId, task.spec, "cancelled", durationMs);
        }
    });
}

function isInterruptedTaskResult(result: unknown): boolean {
    return Boolean(
        result &&
        typeof result === "object" &&
        (("scopeWaiting" in result && result.scopeWaiting) ||
            ("stopped" in result && result.stopped) ||
            ("interrupted" in result && result.interrupted)),
    );
}

function isFinalizedTaskResult(result: unknown): boolean {
    return Boolean(
        result &&
        typeof result === "object" &&
        "alreadyFinalized" in result &&
        result.alreadyFinalized,
    );
}

export async function runTrackedRoleTask<T>(
    db: AppDatabase,
    ctx: LoadedOpContext,
    spec: RoleTaskSpec,
    execute: (handles: TrackedTaskHandles) => Promise<T>,
): Promise<T> {
    const publicId = nanoid(21);
    const handles = await createRoleTaskRows(db, ctx, spec, publicId, Date.now());
    await emitStepEvent(db, ctx, publicId, spec, "running");
    const timer =
        handles.executionId === undefined
            ? undefined
            : setInterval(() => {
                  void renewExecutionLease(db, handles.executionId!).catch(() => {});
              }, 15_000);
    timer?.unref();
    try {
        const result = await execute(handles);
        if (isFinalizedTaskResult(result)) return result;
        if (isInterruptedTaskResult(result)) {
            await finalizeInterruptedRoleTask(db, ctx, handles, "interrupted");
        } else {
            await finalizeRoleTask(db, ctx, handles, { status: "succeeded" });
        }
        return result;
    } catch (error) {
        if (error instanceof ExecutionLeaseLost) throw error;
        if (isOperationControlInterrupt(error)) {
            await finalizeInterruptedRoleTask(
                db,
                ctx,
                handles,
                error.status === "pausing" ? "interrupted" : "cancelled",
            );
            throw error;
        }
        const errorCode = errorCodeForFailure(error);
        await finalizeRoleTask(db, ctx, handles, { status: "failed", errorCode });
        throw error;
    } finally {
        if (timer) clearInterval(timer);
    }
}

async function completeAuxiliaryBrief(params: {
    readonly db: AppDatabase;
    readonly ctx: LoadedOpContext;
    readonly gateway: ModelGateway;
    readonly purpose: ModelPurpose;
    readonly messages: UnifiedMessage[];
    readonly taskId: bigint;
    readonly executionId: bigint;
    readonly requestCeilings?: ModelRequestCeilings;
}): Promise<string | null> {
    const res = await params.gateway.complete(
        {
            purpose: params.purpose,
            messages: params.messages,
            maxOutputTokens: 1200,
            trackAttempt: trackModelAttempt(params),
        },
        params.ctx.runSignal,
    );
    return res.finishReason === "stop" ? res.text.trim() || null : null;
}

export async function runAuxiliaryRoleBrief(params: {
    readonly db: AppDatabase;
    readonly ctx: LoadedOpContext;
    readonly gateway: ModelGateway;
    readonly role: "architect" | "designer" | "product_manager";
    readonly purpose: ModelPurpose;
    readonly title: string;
    readonly instruction: string;
    readonly intent?: RuntimeIntent;
    readonly requestCeilings?: ModelRequestCeilings;
}): Promise<string | null> {
    const { db, ctx, gateway, role, purpose, title, instruction } = params;
    const prompt = assembleAgentPrompt({
        role,
        mode: role === "designer" ? "build" : "plan",
        userLocale: detectLocale(ctx.userPrompt),
        baseVersionId: ctx.project.currentVersionId ? String(ctx.project.currentVersionId) : "v0",
    });
    const messages: UnifiedMessage[] = [
        {
            role: "system",
            content: [
                {
                    type: "text",
                    text: `${prompt.systemPrompt}\n${intentRoleContext(params.intent, role) ?? ""}`,
                },
            ],
        },
        { role: "user", content: [{ type: "text", text: instruction }] },
    ];
    try {
        const control = await checkOperationControlState(db, ctx);
        if (control.stopped || control.steerMessages.length) return null;
        return await runTrackedRoleTask(
            db,
            ctx,
            {
                role,
                kind:
                    role === "architect"
                        ? "design_architecture"
                        : role === "designer"
                          ? "design_ui"
                          : "analyze",
                title,
                goal: instruction,
            },
            async (handles) => {
                if (handles.taskId === undefined || handles.executionId === undefined) {
                    throw new Error("Could not initialize the auxiliary role execution.");
                }
                return completeAuxiliaryBrief({
                    db,
                    ctx,
                    gateway,
                    purpose,
                    messages,
                    taskId: handles.taskId,
                    executionId: handles.executionId,
                    requestCeilings: params.requestCeilings,
                });
            },
        );
    } catch (err) {
        if (
            err instanceof ExecutionLeaseLost ||
            isOperationControlInterrupt(err) ||
            (err instanceof AppError &&
                err.code === "BUDGET_EXCEEDED" &&
                err.details?.reason !== "MODEL_CONTEXT_LIMIT")
        ) {
            throw err;
        }
        console.warn("[role-orchestrator] auxiliary role brief failed", {
            role,
            operation_id: ctx.operation.publicId,
            error: err instanceof Error ? err.message : String(err),
        });
        return null;
    }
}

export async function maybeAppendArchitectBrief(
    db: AppDatabase,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    messagesList: UnifiedMessage[],
    requestCeilings?: ModelRequestCeilings,
    intent?: RuntimeIntent,
): Promise<void> {
    if (!shouldRunArchitect(ctx.userPrompt, Boolean(ctx.project.currentVersionId))) return;
    const brief = await runAuxiliaryRoleBrief({
        db,
        ctx,
        gateway,
        role: "architect",
        purpose: "planning",
        title: "Architecture & Data Contract Review",
        intent,
        instruction: `Summarize data schema, auth boundaries, and high-impact risks in <=6 bullets for: ${ctx.userPrompt}`,
        requestCeilings,
    });
    if (brief) {
        messagesList.push({
            role: "user",
            content: [
                {
                    type: "text",
                    text: `[Architect Brief — 辅助参考，不得覆盖用户原话与已确认范围]\n${brief}`,
                },
            ],
        });
    }
}

export async function maybeAppendDesignerBrief(
    db: AppDatabase,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    messagesList: UnifiedMessage[],
    hasStyleReference = false,
    requestCeilings?: ModelRequestCeilings,
    intent?: RuntimeIntent,
): Promise<boolean> {
    if (
        !shouldRunDesigner(ctx.userPrompt, Boolean(ctx.project.currentVersionId), hasStyleReference)
    ) {
        return false;
    }
    const brief = await runAuxiliaryRoleBrief({
        db,
        ctx,
        gateway,
        role: "designer",
        purpose: "designVision",
        title: "UI Layout & Visual Constraints",
        intent,
        instruction: `Provide concise light-mode UI layout, hierarchy, and responsive rules in <=6 bullets for: ${ctx.userPrompt}`,
        requestCeilings,
    });
    if (brief) {
        messagesList.push({
            role: "user",
            content: [
                {
                    type: "text",
                    text: `[Designer Brief — 辅助参考，不得覆盖用户原话与已确认范围]\n${brief}`,
                },
            ],
        });
    }
    return true;
}

export function buildRoleToolContext(params: {
    readonly db: AppDatabase;
    readonly ctx: LoadedOpContext;
    readonly sandboxProvider: SandboxProvider;
    readonly sandboxId: string;
    readonly workspaceRoot: string;
    readonly mode: "plan" | "build";
    readonly objectStore?: ObjectStore;
}): ToolExecutionContext {
    return {
        sandboxProvider: params.sandboxProvider,
        sandboxId: params.sandboxId,
        workspaceRoot: params.workspaceRoot,
        objectStore: params.objectStore,
        lockedPaths: DEFAULT_LOCKED_PATHS,
        mode: params.mode,
        role: params.mode === "plan" ? "product_manager" : "engineer",
        db: params.db,
        projectId: params.ctx.project.id,
        baseVersionId: params.ctx.operation.baseVersionId,
        operationId: params.ctx.operation.id,
        runId: params.ctx.run.operationId,
    };
}

export async function runTrackedRoleLoop(
    spec: RoleTaskSpec,
    loopParams: Parameters<typeof runModelToolLoop>[0],
): Promise<LoopRunResult> {
    return runTrackedRoleTask(loopParams.db, loopParams.ctx, spec, async (handles) => {
        if (handles.taskId === undefined || handles.executionId === undefined) {
            throw new Error("Could not initialize the role execution.");
        }
        const result = await runModelToolLoop({
            ...loopParams,
            toolCtx: {
                ...loopParams.toolCtx,
                taskId: handles.taskId,
                executionId: handles.executionId,
            },
        });
        if (result.abortErrorCode) {
            throw Object.assign(
                new Error(result.abortReason ?? "Agent execution could not continue."),
                {
                    errorCode: result.abortErrorCode,
                },
            );
        }
        return result;
    });
}

export async function checkLoopHaltedOrClarified(
    db: AppDatabase,
    ctx: LoadedOpContext,
    loopRes: LoopRunResult,
    fallbackReason: string,
): Promise<boolean> {
    if (loopRes.stopped) return true;
    if (loopRes.abortErrorCode) {
        throw Object.assign(new Error(loopRes.abortReason ?? fallbackReason), {
            errorCode: loopRes.abortErrorCode,
        });
    }
    if (loopRes.finished?.kind === "clarification") {
        await finalizeClarificationRequest(db, ctx, loopRes);
        return true;
    }
    return false;
}

export async function runQaVerifyStep(params: {
    readonly db: AppDatabase;
    readonly ctx: LoadedOpContext;
    readonly sandboxProvider: SandboxProvider;
    readonly sandboxId: string;
    readonly workspaceRoot: string;
    readonly round: number;
    readonly intent?: RuntimeIntent;
    readonly verifyScope?: () => Promise<BuildVerifyResult | undefined>;
    readonly runAcceptance?: () => Promise<BuildVerifyResult | undefined>;
}): Promise<BuildVerifyResult> {
    const title =
        params.round === 0 ? "Build & Health Verification" : `Re-verify Round ${params.round + 1}`;
    return runTrackedRoleTask(
        params.db,
        params.ctx,
        {
            role: "qa_engineer",
            kind: "verify",
            title,
            goal: verificationScope(params.intent?.route),
        },
        async () => {
            const scopeFailure = await params.verifyScope?.();
            if (scopeFailure) return scopeFailure;
            const base = await runBuildAndVerify(
                params.sandboxProvider,
                params.sandboxId,
                params.workspaceRoot,
            );
            if (!base.ok || !params.runAcceptance) return base;
            const acceptance = await params.runAcceptance();
            return acceptance
                ? {
                      ...acceptance,
                      buildLogs: [base.buildLogs, acceptance.buildLogs].filter(Boolean).join("\n"),
                      migrationChecked: acceptance.migrationChecked ?? base.migrationChecked,
                      migrationCompatible:
                          acceptance.migrationCompatible ?? base.migrationCompatible,
                  }
                : base;
        },
    );
}
