import { and, asc, eq, inArray, isNull, ne } from "drizzle-orm";
import { nanoid } from "nanoid";
import type {
    AgentRole,
    InteractionKind,
    InteractionStatus,
    ToolCallStatus,
} from "@app-builder/contracts";
import type { DatabaseExecutor, DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    agentRuns,
    agentSteps,
    agentTasks,
    agentToolCalls,
    messages,
    operationInteractions,
    outboxEvents,
    projectOperations,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { AppError } from "../errors.js";
import { appendOperationEvent } from "./operation-service.js";

import {
    getOwnedOperation,
    publicVersionId,
    type OperationRow,
} from "./operation-detail-service.js";
export { getOperationDetail } from "./operation-detail-service.js";

type ToolRow = typeof agentToolCalls.$inferSelect;

function groupToolsByStep(toolRows: readonly ToolRow[]) {
    const toolsByStep = new Map<bigint, ToolRow[]>();
    for (const tool of toolRows) {
        if (!tool.stepId) {
            continue;
        }
        const list = toolsByStep.get(tool.stepId) ?? [];
        list.push(tool);
        toolsByStep.set(tool.stepId, list);
    }
    return toolsByStep;
}

function formatToolSummary(tool: ToolRow): string {
    const args = (tool.sanitizedArgs ?? {}) as Record<string, unknown>;
    const res = (tool.resultSummary ?? {}) as Record<string, unknown>;
    const target =
        typeof args.command === "string"
            ? args.command.trim()
            : typeof args.path === "string"
              ? args.path.trim()
              : "";
    const rawResult =
        typeof res.summary === "string"
            ? res.summary.trim()
            : typeof res.preview === "string"
              ? res.preview.trim()
              : "";
    if (tool.status === "failed") {
        return [target, rawResult].filter(Boolean).join("\n");
    }
    if (target) return target;
    return rawResult.slice(0, 120);
}

function toStepDto(
    step: typeof agentSteps.$inferSelect,
    task: typeof agentTasks.$inferSelect,
    tools: readonly ToolRow[],
) {
    return {
        id: step.publicId,
        taskId: task.publicId,
        role: task.role as AgentRole,
        sequence: step.sequence,
        title: step.title,
        summary: step.summary,
        status: step.status as "running" | "succeeded" | "failed" | "cancelled",
        durationMs: step.durationMs === null ? null : Number(step.durationMs),
        toolCalls: tools.map((tool) => ({
            id: tool.publicId,
            toolName: tool.toolName,
            status: tool.status as ToolCallStatus,
            summary: formatToolSummary(tool),
            durationMs: tool.durationMs === null ? null : Number(tool.durationMs),
            errorCode: tool.errorCode,
        })),
    };
}

export async function getOperationSteps(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    operationPublicId: string,
    roleFilter?: string,
) {
    const { op } = await getOwnedOperation(db, workspaceId, projectPublicId, operationPublicId);
    const stepRows = await db
        .select({ step: agentSteps, task: agentTasks })
        .from(agentSteps)
        .innerJoin(agentTasks, eq(agentTasks.id, agentSteps.taskId))
        .where(eq(agentSteps.operationId, op.id))
        .orderBy(asc(agentSteps.id))
        .limit(500);
    const toolRows = await db
        .select()
        .from(agentToolCalls)
        .where(eq(agentToolCalls.operationId, op.id))
        .orderBy(asc(agentToolCalls.sequence))
        .limit(2000);
    const toolsByStep = groupToolsByStep(toolRows);
    const steps = stepRows
        .filter(({ task }) => !roleFilter || task.role === roleFilter)
        .map(({ step, task }) => toStepDto(step, task, toolsByStep.get(step.id) ?? []));
    return { operationId: op.publicId, detailPurged: op.detailPurgedAt !== null, steps };
}

interface RetryInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    operationPublicId: string;
    expectedCurrentVersionId?: string | null;
}

async function loadRetrySource(tx: DatabaseTransaction, input: RetryInput) {
    const [project] = await tx
        .select()
        .from(projects)
        .where(
            and(
                eq(projects.publicId, input.projectPublicId),
                eq(projects.workspaceId, input.workspaceId),
            ),
        )
        .for("update");
    if (!project || project.status !== "active") {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const [sourceOp] = await tx
        .select()
        .from(projectOperations)
        .where(
            and(
                eq(projectOperations.projectId, project.id),
                eq(projectOperations.publicId, input.operationPublicId),
            ),
        )
        .limit(1);
    if (!sourceOp) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Operation not found" });
    }
    if (!["failed", "cancelled"].includes(sourceOp.status) || sourceOp.kind === "restore") {
        throw new AppError({
            statusCode: 409,
            code: "PROJECT_WRITE_LOCKED",
            message: "Only failed or cancelled plan/build operations can be retried",
        });
    }
    return { project, sourceOp };
}

async function assertRetryPreconditions(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    sourceOp: OperationRow,
    input: RetryInput,
) {
    if (input.expectedCurrentVersionId !== undefined) {
        const current = await publicVersionId(tx, project.currentVersionId);
        if (current !== input.expectedCurrentVersionId) {
            throw new AppError({
                statusCode: 409,
                code: "BASE_VERSION_STALE",
                message: "Project current version changed",
            });
        }
    }
    const [activeWriter] = await tx
        .select({ id: projectOperations.id })
        .from(projectOperations)
        .where(
            and(eq(projectOperations.projectId, project.id), isNull(projectOperations.finishedAt)),
        )
        .limit(1);
    if (activeWriter) {
        throw new AppError({
            statusCode: 409,
            code: "PROJECT_WRITE_LOCKED",
            message: "Another operation is still running for this project",
        });
    }
    const [unresolved] = await tx.select({ id: agentToolCalls.id }).from(agentToolCalls)
        .where(and(eq(agentToolCalls.operationId, sourceOp.id),
            inArray(agentToolCalls.status, ["running", "unknown"]),
            ne(agentToolCalls.sideEffectLevel, "read_only"))).limit(1);
    if (unresolved) {
        throw new AppError({
            statusCode: 409, code: "PROJECT_WRITE_LOCKED",
            message: "An earlier tool outcome must be reconciled before retrying this operation.",
        });
    }
    const [sourceRun] = await tx
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.operationId, sourceOp.id))
        .limit(1);
    if (!sourceRun) {
        throw new AppError({
            statusCode: 409,
            code: "PROJECT_WRITE_LOCKED",
            message: "Operation has no agent run to retry",
        });
    }
    return sourceRun;
}

async function insertRetryOperation(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    sourceOp: OperationRow,
    sourceRun: typeof agentRuns.$inferSelect,
    userId: bigint,
) {
    const [op] = await tx
        .insert(projectOperations)
        .values({
            publicId: nanoid(21),
            projectId: project.id,
            initiatedByUserId: userId,
            kind: sourceOp.kind,
            status: "queued",
            phase: "analyzing",
            baseVersionId: sourceRun.approvedPlanArtifactId
                ? sourceOp.baseVersionId
                : (sourceOp.baseVersionId ?? project.currentVersionId),
            expectedCurrentVersionId: project.currentVersionId,
            retryOfOperationId: sourceOp.id,
        })
        .returning();
    await tx.insert(agentRuns).values({
        operationId: op!.id,
        projectId: project.id,
        conversationId: sourceRun.conversationId,
        inputMessageId: sourceRun.inputMessageId,
        approvedPlanArtifactId: sourceRun.approvedPlanArtifactId,
        orchestratorVersion: sourceRun.orchestratorVersion,
        runtimeVersion: sourceRun.runtimeVersion,
    });
    const [sourceMessage] = await tx
        .select()
        .from(messages)
        .where(eq(messages.id, sourceRun.inputMessageId))
        .limit(1);
    await tx.insert(agentTasks).values({
        publicId: nanoid(21),
        projectId: project.id,
        runId: op!.id,
        role: "product_manager",
        kind: sourceOp.kind === "plan" ? "plan" : "analyze",
        title: "Retry previous operation",
        goal: (sourceMessage?.content ?? "Retry the previous failed operation").slice(0, 500),
        status: "ready",
        inputRevision: 1,
    });
    return op!;
}

async function enqueueRetryOperation(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: OperationRow,
    sourceOp: OperationRow,
) {
    await appendOperationEvent(tx, {
        projectId: project.id,
        projectPublicId: project.publicId,
        operationId: op.id,
        operationPublicId: op.publicId,
        eventType: "operation.status_changed",
        visibility: "user",
        payload: {
            operationId: op.publicId,
            kind: op.kind,
            status: "queued",
            phase: op.phase,
            retryOfOperationId: sourceOp.publicId,
        },
    });
    await tx.insert(outboxEvents).values({
        eventId: nanoid(24),
        aggregateType: "project_operation",
        aggregateId: op.id,
        topic: "queue:agent-execution",
        eventType: "operation.queued",
        payload: { projectPublicId: project.publicId, operationPublicId: op.publicId },
    });
}

export async function retryOperation(db: DatabaseExecutor, input: RetryInput) {
    return db.transaction(async (tx) => {
        const { project, sourceOp } = await loadRetrySource(tx, input);
        const sourceRun = await assertRetryPreconditions(tx, project, sourceOp, input);
        const op = await insertRetryOperation(tx, project, sourceOp, sourceRun, input.userId);
        await enqueueRetryOperation(tx, project, op, sourceOp);
        return { operationId: op.publicId, status: op.status };
    });
}

interface RevalidateInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    interactionPublicId: string;
    operationPublicId?: string;
}

async function expireInteractionForRevalidate(
    tx: DatabaseTransaction,
    interaction: typeof operationInteractions.$inferSelect,
) {
    const elapsed =
        interaction.status === "pending" &&
        interaction.expiresAt !== null &&
        interaction.expiresAt.getTime() <= Date.now();
    if (elapsed) {
        const now = new Date();
        await tx
            .update(operationInteractions)
            .set({
                status: "expired",
                resolvedAt: now,
                updatedAt: now,
            })
            .where(eq(operationInteractions.id, interaction.id));
    }
    if (!elapsed && !["expired", "superseded"].includes(interaction.status)) {
        throw new AppError({
            statusCode: 409,
            code: "INTERACTION_ALREADY_RESOLVED",
            message: "Only expired or superseded interactions can be revalidated",
        });
    }
}

async function lockInteractionForRevalidate(tx: DatabaseTransaction, input: RevalidateInput) {
    const [project] = await tx
        .select()
        .from(projects)
        .where(
            and(
                eq(projects.publicId, input.projectPublicId),
                eq(projects.workspaceId, input.workspaceId),
            ),
        )
        .for("update");
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const scoped = input.operationPublicId
        ? await getOwnedOperation(
              tx,
              input.workspaceId,
              input.projectPublicId,
              input.operationPublicId,
          )
        : null;
    const [interaction] = await tx
        .select()
        .from(operationInteractions)
        .where(
            and(
                eq(operationInteractions.projectId, project.id),
                eq(operationInteractions.publicId, input.interactionPublicId),
                scoped ? eq(operationInteractions.operationId, scoped.op.id) : undefined,
            ),
        )
        .for("update");
    if (!interaction) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Interaction not found",
        });
    }
    await expireInteractionForRevalidate(tx, interaction);
    return { project, interaction };
}

async function insertFreshInteraction(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    interaction: typeof operationInteractions.$inferSelect,
    now: Date,
) {
    const [op] = await tx
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.id, interaction.operationId))
        .limit(1);
    const [fresh] = await tx
        .insert(operationInteractions)
        .values({
            publicId: nanoid(21),
            projectId: project.id,
            operationId: interaction.operationId,
            taskId: interaction.taskId,
            kind: interaction.kind,
            blockingScope: interaction.blockingScope,
            status: "pending",
            promptPayload: interaction.promptPayload,
            bindingSnapshot: interaction.bindingSnapshot,
            expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
        })
        .returning();
    await appendOperationEvent(tx, {
        projectId: project.id,
        projectPublicId: project.publicId,
        operationId: interaction.operationId,
        operationPublicId: op!.publicId,
        eventType: "interaction.requested",
        visibility: "user",
        payload: {
            operationId: op!.publicId,
            interactionId: fresh!.publicId,
            kind: fresh!.kind,
            revalidatedFrom: interaction.publicId,
        },
    });
    return { op: op!, fresh: fresh! };
}

export async function revalidateInteraction(db: DatabaseExecutor, input: RevalidateInput) {
    const now = new Date();
    return db.transaction(async (tx) => {
        const { project, interaction } = await lockInteractionForRevalidate(tx, input);
        const { op, fresh } = await insertFreshInteraction(tx, project, interaction, now);
        return {
            id: fresh.publicId,
            operationId: op.publicId,
            kind: fresh.kind as InteractionKind,
            blockingScope: fresh.blockingScope as "operation" | "task",
            status: fresh.status as InteractionStatus,
            promptPayload: fresh.promptPayload as Record<string, unknown>,
            expiresAt: fresh.expiresAt?.toISOString() ?? null,
            resolvedAt: null,
        };
    });
}
