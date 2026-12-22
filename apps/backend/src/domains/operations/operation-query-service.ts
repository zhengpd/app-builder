import { and, asc, eq, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import type {
    AgentRole,
    InteractionKind,
    InteractionStatus,
    OperationPhase,
    OperationStatus,
    ToolCallStatus,
} from "@app-builder/contracts";
import type { DatabaseExecutor, DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    agentRuns,
    agentSteps,
    agentTasks,
    agentToolCalls,
    deliveryCandidates,
    messages,
    operationInteractions,
    outboxEvents,
    projectOperations,
    projects,
    projectVersions,
} from "../../infrastructure/db/schema/index.js";
import { AppError } from "../errors.js";
import { appendOperationEvent } from "./operation-service.js";

type OperationRow = typeof projectOperations.$inferSelect;

async function getOwnedOperation(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    operationPublicId: string,
): Promise<{ project: typeof projects.$inferSelect; op: OperationRow }> {
    const [project] = await db
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(
            and(
                eq(projectOperations.projectId, project.id),
                eq(projectOperations.publicId, operationPublicId),
            ),
        )
        .limit(1);
    if (!op) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Operation not found" });
    }
    return { project, op };
}

async function publicVersionId(
    db: DatabaseExecutor,
    versionId: bigint | null,
): Promise<string | null> {
    if (!versionId) {
        return null;
    }
    const [ver] = await db
        .select({ publicId: projectVersions.publicId })
        .from(projectVersions)
        .where(eq(projectVersions.id, versionId))
        .limit(1);
    return ver?.publicId ?? null;
}

export async function getOperationDetail(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    operationPublicId: string,
) {
    const { op } = await getOwnedOperation(db, workspaceId, projectPublicId, operationPublicId);
    const pending = await db
        .select({ publicId: operationInteractions.publicId })
        .from(operationInteractions)
        .where(
            and(
                eq(operationInteractions.operationId, op.id),
                eq(operationInteractions.status, "pending"),
            ),
        );
    const [candidate] = await db
        .select({ publicId: deliveryCandidates.publicId })
        .from(deliveryCandidates)
        .where(eq(deliveryCandidates.operationId, op.id))
        .orderBy(asc(deliveryCandidates.id))
        .limit(1);
    const retryOf = op.retryOfOperationId
        ? ((
              await db
                  .select({ publicId: projectOperations.publicId })
                  .from(projectOperations)
                  .where(eq(projectOperations.id, op.retryOfOperationId))
                  .limit(1)
          )[0]?.publicId ?? null)
        : null;
    return {
        id: op.publicId,
        kind: op.kind as "plan" | "build" | "restore",
        status: op.status as OperationStatus,
        phase: (op.phase ?? null) as OperationPhase | null,
        inputRevision: op.inputRevision,
        errorCode: op.errorCode,
        startedAt: op.startedAt?.toISOString() ?? null,
        finishedAt: op.finishedAt?.toISOString() ?? null,
        createdAt: op.createdAt.toISOString(),
        baseVersionId: await publicVersionId(db, op.baseVersionId),
        expectedCurrentVersionId: await publicVersionId(db, op.expectedCurrentVersionId),
        retryOfOperationId: retryOf,
        detailPurged: op.detailPurgedAt !== null,
        pendingInteractionIds: pending.map((p) => p.publicId),
        latestCandidateId: candidate?.publicId ?? null,
        eventCursor: null,
    };
}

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
            summary:
                typeof (tool.resultSummary as Record<string, unknown> | null)?.summary === "string"
                    ? ((tool.resultSummary as Record<string, unknown>).summary as string)
                    : "",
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
            baseVersionId: sourceOp.baseVersionId ?? project.currentVersionId,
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
    const [interaction] = await tx
        .select()
        .from(operationInteractions)
        .where(
            and(
                eq(operationInteractions.projectId, project.id),
                eq(operationInteractions.publicId, input.interactionPublicId),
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
    if (!["expired", "superseded"].includes(interaction.status)) {
        throw new AppError({
            statusCode: 409,
            code: "INTERACTION_ALREADY_RESOLVED",
            message: "Only expired or superseded interactions can be revalidated",
        });
    }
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
