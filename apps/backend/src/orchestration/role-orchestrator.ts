import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { AgentRole, SupportedLocale } from "@app-builder/contracts";
import {
    ProviderRequestError,
    type ModelGateway,
    type ModelPurpose,
    type UnifiedMessage,
} from "../agents/model-gateway.js";
import { assembleAgentPrompt } from "../agents/prompt-assembler.js";
import { appendOperationEvent } from "../domains/operations/operation-service.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import { agentExecutions, agentSteps, agentTasks } from "../infrastructure/db/schema/index.js";
import type { SandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { runBuildAndVerify, type BuildVerifyResult } from "./build-verifier.js";
import { finalizeClarificationRequest } from "./delivery-approval-helper.js";
import { runModelToolLoop, type LoadedOpContext, type LoopRunResult } from "./operation-loop.js";
import { DEFAULT_LOCKED_PATHS, type ToolExecutionContext } from "./tool-executor.js";
import { recordModelRequestUsage } from "./usage-recorder.js";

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
    db: AppDatabase,
    ctx: LoadedOpContext,
    taskPublicId: string,
    spec: RoleTaskSpec,
    status: "running" | "succeeded" | "failed",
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

interface TrackedTaskHandles {
    readonly taskId?: bigint;
    readonly executionId?: bigint;
    readonly stepId?: bigint;
    readonly publicId: string;
    readonly spec: RoleTaskSpec;
    readonly startedAt: number;
}

async function insertExecutionAndStep(
    db: AppDatabase,
    ctx: LoadedOpContext,
    spec: RoleTaskSpec,
    taskId: bigint,
    now: Date,
): Promise<{ executionId?: bigint; stepId?: bigint }> {
    const [exec] = await db
        .insert(agentExecutions)
        .values({
            publicId: nanoid(21),
            projectId: ctx.project.id,
            runId: ctx.run.operationId,
            taskId,
            attemptNumber: 1,
            status: "running",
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

async function createRoleTaskRows(
    db: AppDatabase,
    ctx: LoadedOpContext,
    spec: RoleTaskSpec,
    publicId: string,
    startedAt: number,
): Promise<TrackedTaskHandles> {
    const now = new Date(startedAt);
    const [task] = await db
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
            attemptCount: 1,
            startedAt: now,
        })
        .returning({ id: agentTasks.id });
    if (!task) return { publicId, spec, startedAt };
    const { executionId, stepId } = await insertExecutionAndStep(db, ctx, spec, task.id, now);
    return { taskId: task.id, executionId, stepId, publicId, spec, startedAt };
}

async function finalizeRoleTask(
    db: AppDatabase,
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
    if (task.taskId !== undefined) {
        await db.update(agentTasks).set(patch).where(eq(agentTasks.id, task.taskId));
    }
    if (task.executionId !== undefined) {
        await db.update(agentExecutions).set(patch).where(eq(agentExecutions.id, task.executionId));
    }
    if (task.stepId !== undefined) {
        await db
            .update(agentSteps)
            .set({ status: outcome.status, durationMs: BigInt(durationMs), finishedAt: now })
            .where(eq(agentSteps.id, task.stepId));
    }
    await emitStepEvent(db, ctx, task.publicId, task.spec, outcome.status, durationMs);
}

export async function runTrackedRoleTask<T>(
    db: AppDatabase,
    ctx: LoadedOpContext,
    spec: RoleTaskSpec,
    execute: () => Promise<T>,
): Promise<T> {
    const publicId = nanoid(21);
    const handles = await createRoleTaskRows(db, ctx, spec, publicId, Date.now());
    await emitStepEvent(db, ctx, publicId, spec, "running");
    try {
        const result = await execute();
        await finalizeRoleTask(db, ctx, handles, { status: "succeeded" });
        return result;
    } catch (error) {
        const errorCode =
            typeof (error as { errorCode?: unknown })?.errorCode === "string"
                ? (error as { errorCode: string }).errorCode
                : "INTERNAL_ERROR";
        await finalizeRoleTask(db, ctx, handles, { status: "failed", errorCode });
        throw error;
    }
}

async function completeAuxiliaryBrief(params: {
    readonly db: AppDatabase;
    readonly ctx: LoadedOpContext;
    readonly gateway: ModelGateway;
    readonly purpose: ModelPurpose;
    readonly messages: UnifiedMessage[];
}): Promise<string | null> {
    const startedAt = Date.now();
    try {
        const res = await params.gateway.complete({
            purpose: params.purpose,
            messages: params.messages,
            maxOutputTokens: 1200,
        });
        await recordModelRequestUsage(params.db, {
            workspaceId: params.ctx.project.workspaceId,
            projectId: params.ctx.project.id,
            operationId: params.ctx.operation.id,
            operationKind: params.ctx.operation.kind,
            purpose: params.purpose,
            provider: "deepseek",
            endpointId: res.endpointId,
            modelName: res.modelName,
            status: "succeeded",
            durationMs: Date.now() - startedAt,
            usage: res.usage,
        });
        const text = res.text.trim();
        return text.length > 0 ? text : null;
    } catch (error) {
        const providerErr = error instanceof ProviderRequestError ? error : null;
        await recordModelRequestUsage(params.db, {
            workspaceId: params.ctx.project.workspaceId,
            projectId: params.ctx.project.id,
            operationId: params.ctx.operation.id,
            operationKind: params.ctx.operation.kind,
            purpose: params.purpose,
            provider: "deepseek",
            endpointId: providerErr?.endpointId ?? "unknown",
            modelName: providerErr?.modelName ?? "unknown",
            status: "failed",
            durationMs: Date.now() - startedAt,
            errorCode:
                providerErr?.operationErrorCode ??
                (providerErr?.statusCode ? `HTTP_${providerErr.statusCode}` : "MODEL_ERROR"),
        });
        throw error;
    }
}

export async function runAuxiliaryRoleBrief(params: {
    readonly db: AppDatabase;
    readonly ctx: LoadedOpContext;
    readonly gateway: ModelGateway;
    readonly role: "architect" | "designer";
    readonly purpose: ModelPurpose;
    readonly title: string;
    readonly instruction: string;
}): Promise<string | null> {
    const { db, ctx, gateway, role, purpose, title, instruction } = params;
    const prompt = assembleAgentPrompt({
        role,
        mode: role === "architect" ? "plan" : "build",
        userLocale: detectLocale(ctx.userPrompt),
        baseVersionId: ctx.project.currentVersionId ? String(ctx.project.currentVersionId) : "v0",
    });
    const messages: UnifiedMessage[] = [
        { role: "system", content: [{ type: "text", text: prompt.systemPrompt }] },
        { role: "user", content: [{ type: "text", text: instruction }] },
    ];
    try {
        return await runTrackedRoleTask(
            db,
            ctx,
            {
                role,
                kind: role === "architect" ? "design_architecture" : "design_ui",
                title,
                goal: instruction,
            },
            () => completeAuxiliaryBrief({ db, ctx, gateway, purpose, messages }),
        );
    } catch (err) {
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
): Promise<void> {
    if (!shouldRunArchitect(ctx.userPrompt, Boolean(ctx.project.currentVersionId))) return;
    const brief = await runAuxiliaryRoleBrief({
        db,
        ctx,
        gateway,
        role: "architect",
        purpose: "planning",
        title: "Architecture & Data Contract Review",
        instruction: `Summarize data schema, auth boundaries, and high-impact risks in <=6 bullets for: ${ctx.userPrompt}`,
    });
    if (brief) {
        messagesList.push({
            role: "user",
            content: [{ type: "text", text: `[Architect Brief]\n${brief}` }],
        });
    }
}

export async function maybeAppendDesignerBrief(
    db: AppDatabase,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    messagesList: UnifiedMessage[],
    hasStyleReference = false,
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
        instruction: `Provide concise light-mode UI layout, hierarchy, and responsive rules in <=6 bullets for: ${ctx.userPrompt}`,
    });
    if (brief) {
        messagesList.push({
            role: "user",
            content: [{ type: "text", text: `[Designer Brief]\n${brief}` }],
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
}): ToolExecutionContext {
    return {
        sandboxProvider: params.sandboxProvider,
        sandboxId: params.sandboxId,
        workspaceRoot: params.workspaceRoot,
        lockedPaths: DEFAULT_LOCKED_PATHS,
        mode: params.mode,
        role: params.mode === "plan" ? "product_manager" : "engineer",
        db: params.db,
        projectId: params.ctx.project.id,
        operationId: params.ctx.operation.id,
        runId: params.ctx.run.operationId,
    };
}

export async function runTrackedRoleLoop(
    spec: RoleTaskSpec,
    loopParams: Parameters<typeof runModelToolLoop>[0],
): Promise<LoopRunResult> {
    return runTrackedRoleTask(loopParams.db, loopParams.ctx, spec, () =>
        runModelToolLoop(loopParams),
    );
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
            goal: "Verify TypeScript build, SQLite migrations, and runtime health",
        },
        () => runBuildAndVerify(params.sandboxProvider, params.sandboxId, params.workspaceRoot),
    );
}
