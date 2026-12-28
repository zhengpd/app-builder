import {
    cancelUnresolvedInstructions,
    lockInstructionConversations,
} from "./instruction-revisions.js";
import { hasDispatchedImageGeneration } from "./image-attempt-ledger.js";
import { closeRunClock } from "./run-budget.js";
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { appendOperationEvent } from "../domains/operations/operation-service.js";
import { isTerminalOperationStatus } from "../domains/operations/state-machine.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import type { DatabaseExecutor, DatabaseTransaction } from "../infrastructure/db/tx.js";
import {
    agentExecutions,
    agentSteps,
    agentTasks,
    agentToolCalls,
    modelRequests,
    operationCheckpoints,
    operationUsageSummaries,
    outboxEvents,
    projectOperations,
    projects,
    usageReservations,
} from "../infrastructure/db/schema/index.js";

type ClosedModelRequestRow = { id: bigint; workspaceId: bigint; projectId: bigint };

async function closeInFlightModelRequests(
    tx: DatabaseTransaction,
    input: { operationId: bigint; executionId?: bigint },
    now: Date,
): Promise<ClosedModelRequestRow[]> {
    return tx
        .update(modelRequests)
        .set({
            status: "timeout",
            usageSource: "unknown",
            errorCode: "EXECUTION_INTERRUPTED",
            finishedAt: now,
        })
        .where(
            and(
                eq(modelRequests.operationId, input.operationId),
                ...(input.executionId !== undefined
                    ? [eq(modelRequests.executionId, input.executionId)]
                    : []),
                eq(modelRequests.status, "in_flight"),
            ),
        )
        .returning({
            id: modelRequests.id,
            workspaceId: modelRequests.workspaceId,
            projectId: modelRequests.projectId,
        });
}

async function upsertInterruptedUsageSummary(
    tx: DatabaseTransaction,
    input: { operationId: bigint; operationKind: string },
    closed: ClosedModelRequestRow[],
    now: Date,
): Promise<void> {
    const count = closed.length;
    await tx
        .insert(operationUsageSummaries)
        .values({
            workspaceId: closed[0]!.workspaceId,
            projectId: closed[0]!.projectId,
            operationId: input.operationId,
            operationKind: input.operationKind,
            requestCount: count,
            failedRequestCount: count,
            hasUnknownUsage: true,
            hasPendingReconciliation: true,
            updatedAt: now,
        })
        .onConflictDoUpdate({
            target: operationUsageSummaries.operationId,
            set: {
                requestCount: sql`${operationUsageSummaries.requestCount} + ${count}`,
                failedRequestCount: sql`${operationUsageSummaries.failedRequestCount} + ${count}`,
                hasUnknownUsage: true,
                hasPendingReconciliation: true,
                updatedAt: now,
            },
        });
}

async function closeInterruptedModelRequests(
    tx: DatabaseTransaction,
    input: { operationId: bigint; operationKind: string; executionId?: bigint },
    now: Date,
): Promise<void> {
    const closed = await closeInFlightModelRequests(tx, input, now);
    if (closed.length === 0) return;
    await tx
        .update(usageReservations)
        .set({ status: "pending_reconciliation", updatedAt: now })
        .where(
            and(
                inArray(
                    usageReservations.modelRequestId,
                    closed.map((row) => row.id),
                ),
                eq(usageReservations.status, "reserved"),
            ),
        );
    await upsertInterruptedUsageSummary(tx, input, closed, now);
}

async function snapshotCoversSandboxWrites(
    tx: DatabaseTransaction,
    operationId: bigint,
    workspaceCreatedAt: Date | undefined,
): Promise<boolean> {
    const [lastWrite] = await tx
        .select({ updatedAt: agentToolCalls.updatedAt })
        .from(agentToolCalls)
        .where(
            and(
                eq(agentToolCalls.operationId, operationId),
                eq(agentToolCalls.sideEffectLevel, "sandbox_write"),
                inArray(agentToolCalls.status, ["succeeded", "failed", "unknown"]),
            ),
        )
        .orderBy(desc(agentToolCalls.updatedAt), desc(agentToolCalls.id))
        .limit(1);
    if (!lastWrite) return true;
    if (!workspaceCreatedAt) return false;
    return workspaceCreatedAt.getTime() >= lastWrite.updatedAt.getTime();
}

async function closeExecutionTools(
    tx: DatabaseTransaction,
    executionId: bigint,
    now: Date,
): Promise<void> {
    await tx
        .update(agentToolCalls)
        .set({ status: "unknown", updatedAt: now })
        .where(
            and(
                eq(agentToolCalls.executionId, executionId),
                eq(agentToolCalls.status, "running"),
                ne(agentToolCalls.sideEffectLevel, "read_only"),
            ),
        );
    await tx
        .update(agentToolCalls)
        .set({
            status: "failed",
            errorCode: "EXECUTION_INTERRUPTED",
            resultSummary: {
                ok: false,
                summary: "Read-only tool was interrupted when the Worker lease expired.",
            },
            updatedAt: now,
        })
        .where(
            and(
                eq(agentToolCalls.executionId, executionId),
                eq(agentToolCalls.status, "running"),
                eq(agentToolCalls.sideEffectLevel, "read_only"),
            ),
        );
}

async function closeUnresolvedToolsForTerminalOperation(
    tx: DatabaseExecutor,
    operationId: bigint,
    now: Date,
): Promise<void> {
    // Terminal runs seed future retries from clean repo state and never auto-replay sandbox writes.
    await tx
        .update(agentToolCalls)
        .set({
            status: "failed",
            errorCode: "EXECUTION_INTERRUPTED",
            resultSummary: {
                ok: false,
                summary:
                    "Tool outcome unconfirmed at terminal operation closure; closed as failed without replay.",
            },
            updatedAt: now,
        })
        .where(
            and(
                eq(agentToolCalls.operationId, operationId),
                ne(agentToolCalls.sideEffectLevel, "read_only"),
                inArray(agentToolCalls.status, ["running", "unknown"]),
            ),
        );
}

const NON_TERMINAL_TASK_STATUSES = ["pending", "blocked", "ready", "running", "waiting_for_user"];

async function closeStepsForOperation(
    tx: DatabaseTransaction,
    operationId: bigint,
    now: Date,
    executionId?: bigint,
    stepStatus: "failed" | "cancelled" = "failed",
): Promise<void> {
    await tx
        .update(agentSteps)
        .set({ status: stepStatus, finishedAt: now })
        .where(
            and(
                eq(agentSteps.operationId, operationId),
                ...(executionId !== undefined ? [eq(agentSteps.executionId, executionId)] : []),
                eq(agentSteps.status, "running"),
            ),
        );
}

async function closeRemainingOperationTasks(
    tx: DatabaseTransaction,
    operationId: bigint,
    taskStatus: "failed" | "cancelled",
    now: Date,
): Promise<void> {
    await tx
        .update(agentTasks)
        .set({ status: taskStatus, finishedAt: now, updatedAt: now })
        .where(
            and(
                eq(agentTasks.runId, operationId),
                inArray(agentTasks.status, NON_TERMINAL_TASK_STATUSES),
            ),
        );
    await closeStepsForOperation(
        tx,
        operationId,
        now,
        undefined,
        taskStatus === "cancelled" ? "cancelled" : "failed",
    );
}

async function hasReadOnlyExecutionFacts(
    tx: DatabaseTransaction,
    operationId: bigint,
): Promise<boolean> {
    const [readOnlyTask] = await tx
        .select({ id: agentTasks.id })
        .from(agentTasks)
        .where(
            and(
                eq(agentTasks.runId, operationId),
                eq(agentTasks.role, "engineer"),
                eq(agentTasks.kind, "analyze"),
                isNotNull(agentTasks.startedAt),
            ),
        )
        .limit(1);
    if (!readOnlyTask) return false;
    const [writeTask] = await tx
        .select({ id: agentTasks.id })
        .from(agentTasks)
        .where(
            and(
                eq(agentTasks.runId, operationId),
                inArray(agentTasks.kind, ["implement", "verify", "deliver"]),
                isNotNull(agentTasks.startedAt),
            ),
        )
        .limit(1);
    if (writeTask) return false;
    const [nonReadOnlyTool] = await tx
        .select({ id: agentToolCalls.id })
        .from(agentToolCalls)
        .where(
            and(
                eq(agentToolCalls.operationId, operationId),
                ne(agentToolCalls.sideEffectLevel, "read_only"),
            ),
        )
        .limit(1);
    return !nonReadOnlyTool;
}

export async function recoverExpiredExecutions(db: AppDatabase, now = new Date()): Promise<void> {
    const expired = await db
        .select({ id: agentExecutions.id, operationId: agentExecutions.runId })
        .from(agentExecutions)
        .where(and(eq(agentExecutions.status, "running"), lt(agentExecutions.leaseExpiresAt, now)))
        .limit(30);
    for (const execution of expired) {
        await db.transaction(async (tx) => {
            await lockInstructionConversations(tx, execution.operationId);
            const [operation] = await tx
                .select()
                .from(projectOperations)
                .where(eq(projectOperations.id, execution.operationId))
                .for("update");
            if (!operation) return;
            if (
                isTerminalOperationStatus(
                    operation.status as Parameters<typeof isTerminalOperationStatus>[0],
                )
            ) {
                const [closed] = await tx
                    .update(agentExecutions)
                    .set({
                        status: "interrupted",
                        leaseGeneration: sql`${agentExecutions.leaseGeneration} + 1`,
                        finishedAt: now,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(agentExecutions.id, execution.id),
                            eq(agentExecutions.status, "running"),
                            lt(agentExecutions.leaseExpiresAt, now),
                        ),
                    )
                    .returning({ taskId: agentExecutions.taskId });
                if (!closed) return;
                await tx
                    .update(projectOperations)
                    .set({ budgetSnapshot: closeRunClock(now), updatedAt: now })
                    .where(eq(projectOperations.id, operation.id));
                await closeStepsForOperation(tx, operation.id, now, execution.id);
                await tx
                    .update(agentTasks)
                    .set({ status: "cancelled", finishedAt: now, updatedAt: now })
                    .where(
                        and(
                            eq(agentTasks.id, closed.taskId),
                            inArray(agentTasks.status, NON_TERMINAL_TASK_STATUSES),
                        ),
                    );
                await closeExecutionTools(tx, execution.id, now);
                await closeUnresolvedToolsForTerminalOperation(tx, operation.id, now);
                await closeInterruptedModelRequests(
                    tx,
                    {
                        operationId: operation.id,
                        operationKind: operation.kind,
                        executionId: execution.id,
                    },
                    now,
                );
                return;
            }
            if (!["running", "pausing", "cancelling"].includes(operation.status)) return;
            if (
                operation.workerLeaseExpiresAt &&
                operation.workerLeaseExpiresAt.getTime() > now.getTime()
            ) {
                return;
            }
            const [interrupted] = await tx
                .update(agentExecutions)
                .set({
                    status: "interrupted",
                    leaseGeneration: sql`${agentExecutions.leaseGeneration} + 1`,
                    finishedAt: now,
                    updatedAt: now,
                })
                .where(
                    and(
                        eq(agentExecutions.id, execution.id),
                        eq(agentExecutions.status, "running"),
                        lt(agentExecutions.leaseExpiresAt, now),
                    ),
                )
                .returning({ taskId: agentExecutions.taskId });
            if (!interrupted) return;
            await tx
                .update(agentTasks)
                .set({ status: "failed", finishedAt: now, updatedAt: now })
                .where(
                    and(
                        eq(agentTasks.id, interrupted.taskId),
                        inArray(agentTasks.status, NON_TERMINAL_TASK_STATUSES),
                    ),
                );
            await closeStepsForOperation(tx, operation.id, now, execution.id);
            await closeExecutionTools(tx, execution.id, now);
            await closeInterruptedModelRequests(
                tx,
                {
                    operationId: operation.id,
                    operationKind: operation.kind,
                    executionId: execution.id,
                },
                now,
            );
            const [unknown] = await tx
                .select({ id: agentToolCalls.id })
                .from(agentToolCalls)
                .where(
                    and(
                        eq(agentToolCalls.operationId, operation.id),
                        ne(agentToolCalls.sideEffectLevel, "read_only"),
                        inArray(agentToolCalls.status, ["running", "unknown"]),
                    ),
                )
                .limit(1);
            const [saved] = await tx
                .select({ id: operationCheckpoints.id, createdAt: operationCheckpoints.createdAt })
                .from(operationCheckpoints)
                .where(
                    and(
                        eq(operationCheckpoints.operationId, operation.id),
                        eq(operationCheckpoints.kind, "workspace"),
                        eq(operationCheckpoints.isActive, true),
                    ),
                )
                .limit(1);
            const snapshotCoversWrites = await snapshotCoversSandboxWrites(
                tx,
                operation.id,
                saved?.createdAt,
            );
            const [otherLive] = await tx
                .select({ id: agentExecutions.id })
                .from(agentExecutions)
                .where(
                    and(
                        eq(agentExecutions.runId, operation.id),
                        eq(agentExecutions.status, "running"),
                        gt(agentExecutions.leaseExpiresAt, now),
                    ),
                )
                .limit(1);
            if (otherLive) return;
            if (operation.status !== "running") {
                const readOnlyBuild =
                    operation.kind === "build"
                        ? await hasReadOnlyExecutionFacts(tx, operation.id)
                        : false;
                const canPause =
                    operation.status === "pausing" &&
                    (operation.kind === "plan" ||
                        readOnlyBuild ||
                        (Boolean(saved) && snapshotCoversWrites));
                const nextStatus =
                    operation.status === "cancelling"
                        ? "cancelled"
                        : canPause
                          ? "paused"
                          : "failed";
                const isTerminal = nextStatus === "cancelled" || nextStatus === "failed";
                await tx
                    .update(projectOperations)
                    .set({
                        status: nextStatus,
                        errorCode: nextStatus === "failed" ? "INTERNAL_ERROR" : null,
                        workerId: null,
                        workerLeaseExpiresAt: null,
                        budgetSnapshot: closeRunClock(now),
                        phase: null,
                        ...(isTerminal ? { finishedAt: now } : {}),
                        updatedAt: now,
                    })
                    .where(eq(projectOperations.id, operation.id));
                await closeRemainingOperationTasks(
                    tx,
                    operation.id,
                    nextStatus === "cancelled" ? "cancelled" : "failed",
                    now,
                );
                if (isTerminal) {
                    await cancelUnresolvedInstructions(tx, operation.id, now);
                    await closeUnresolvedToolsForTerminalOperation(tx, operation.id, now);
                }
                const [interruptedProject] = await tx
                    .select({ publicId: projects.publicId })
                    .from(projects)
                    .where(eq(projects.id, operation.projectId));
                await appendOperationEvent(tx, {
                    projectId: operation.projectId,
                    projectPublicId: interruptedProject!.publicId,
                    operationId: operation.id,
                    operationPublicId: operation.publicId,
                    visibility: "user",
                    eventType: "operation.status_changed",
                    payload: {
                        operationId: operation.publicId,
                        kind: operation.kind,
                        status: nextStatus,
                        phase: null,
                        ...(nextStatus === "failed"
                            ? {
                                  errorCode: "INTERNAL_ERROR",
                                  finishedAt: now.toISOString(),
                              }
                            : {}),
                    },
                });
                return;
            }
            const [external] = await tx
                .select({ id: agentToolCalls.id })
                .from(agentToolCalls)
                .where(
                    and(
                        eq(agentToolCalls.operationId, operation.id),
                        eq(agentToolCalls.sideEffectLevel, "stateful_external"),
                        eq(agentToolCalls.status, "succeeded"),
                    ),
                )
                .limit(1);
            const dispatchedImage = await hasDispatchedImageGeneration(tx, operation.id);
            const readOnlyBuild =
                operation.kind === "build"
                    ? await hasReadOnlyExecutionFacts(tx, operation.id)
                    : false;
            const retry =
                !unknown &&
                !external &&
                !dispatchedImage &&
                (operation.kind === "plan" || readOnlyBuild || (!!saved && snapshotCoversWrites));
            const status = retry ? "preparing" : "failed";
            const errorCode = retry ? null : "INTERNAL_ERROR";
            await tx
                .update(projectOperations)
                .set({
                    status,
                    errorCode,
                    phase: null,
                    finishedAt: retry ? null : now,
                    workerId: null,
                    workerLeaseExpiresAt: null,
                    budgetSnapshot: closeRunClock(now),
                    updatedAt: now,
                })
                .where(eq(projectOperations.id, operation.id));
            const [project] = await tx
                .select({ publicId: projects.publicId })
                .from(projects)
                .where(eq(projects.id, operation.projectId));
            await appendOperationEvent(tx, {
                projectId: operation.projectId,
                projectPublicId: project!.publicId,
                operationId: operation.id,
                operationPublicId: operation.publicId,
                visibility: "user",
                eventType: "operation.status_changed",
                payload: {
                    operationId: operation.publicId,
                    kind: operation.kind,
                    status,
                    phase: null,
                    ...(errorCode ? { errorCode, finishedAt: now.toISOString() } : {}),
                },
            });
            if (!retry) {
                await cancelUnresolvedInstructions(tx, operation.id, now);
                await closeRemainingOperationTasks(tx, operation.id, "failed", now);
                await closeUnresolvedToolsForTerminalOperation(tx, operation.id, now);
                return;
            }
            await tx.insert(outboxEvents).values({
                eventId: nanoid(24),
                aggregateType: "project_operation",
                aggregateId: operation.id,
                topic: "queue:agent-execution",
                eventType: "operation.queued",
                payload: {
                    projectPublicId: project!.publicId,
                    operationPublicId: operation.publicId,
                },
            });
        });
    }
}

const ORPHANED_RUNNING_STALE_MS = 120_000;

/**
 * An operation-level worker claim covers phases that do not hold an AgentExecution,
 * including the gap between tasks and after a role finishes. A claim whose lease
 * expired (or a legacy unclaimed stale row) with no live Execution can be recovered.
 */
export async function recoverOrphanedRunningOperations(
    db: AppDatabase,
    now = new Date(),
): Promise<number> {
    const cutoff = new Date(now.getTime() - ORPHANED_RUNNING_STALE_MS);
    const candidates = await db
        .select({ id: projectOperations.id })
        .from(projectOperations)
        .where(
            and(
                inArray(projectOperations.status, ["running", "pausing", "cancelling"]),
                inArray(projectOperations.kind, ["plan", "build", "restore"]),
                or(
                    and(
                        isNull(projectOperations.workerLeaseExpiresAt),
                        lt(projectOperations.updatedAt, cutoff),
                    ),
                    lt(projectOperations.workerLeaseExpiresAt, now),
                ),
            ),
        )
        .limit(30);
    let recovered = 0;
    for (const candidate of candidates) {
        const didRecover = await db.transaction(async (tx) => {
            await lockInstructionConversations(tx, candidate.id);
            const [operation] = await tx
                .select()
                .from(projectOperations)
                .where(eq(projectOperations.id, candidate.id))
                .for("update");
            if (
                !operation ||
                !["running", "pausing", "cancelling"].includes(operation.status) ||
                (operation.workerLeaseExpiresAt === null
                    ? operation.updatedAt >= cutoff
                    : operation.workerLeaseExpiresAt.getTime() >= now.getTime())
            ) {
                return false;
            }
            const [liveExecution] = await tx
                .select({ id: agentExecutions.id })
                .from(agentExecutions)
                .where(
                    and(
                        eq(agentExecutions.runId, operation.id),
                        inArray(agentExecutions.status, ["created", "running"]),
                        gt(agentExecutions.leaseExpiresAt, now),
                    ),
                )
                .limit(1);
            if (liveExecution) return false;
            const [savedWorkspace] = await tx
                .select({ id: operationCheckpoints.id, createdAt: operationCheckpoints.createdAt })
                .from(operationCheckpoints)
                .where(
                    and(
                        eq(operationCheckpoints.operationId, operation.id),
                        eq(operationCheckpoints.kind, "workspace"),
                        eq(operationCheckpoints.isActive, true),
                    ),
                )
                .limit(1);
            await tx
                .update(agentToolCalls)
                .set({ status: "unknown", updatedAt: now })
                .where(
                    and(
                        eq(agentToolCalls.operationId, operation.id),
                        eq(agentToolCalls.status, "running"),
                        ne(agentToolCalls.sideEffectLevel, "read_only"),
                    ),
                );
            await tx
                .update(agentToolCalls)
                .set({
                    status: "failed",
                    errorCode: "EXECUTION_INTERRUPTED",
                    resultSummary: {
                        ok: false,
                        summary: "Read-only tool was interrupted when the Worker lease expired.",
                    },
                    updatedAt: now,
                })
                .where(
                    and(
                        eq(agentToolCalls.operationId, operation.id),
                        eq(agentToolCalls.status, "running"),
                        eq(agentToolCalls.sideEffectLevel, "read_only"),
                    ),
                );
            await closeInterruptedModelRequests(
                tx,
                { operationId: operation.id, operationKind: operation.kind },
                now,
            );
            if (operation.status !== "running") {
                const snapshotCoversWrites = await snapshotCoversSandboxWrites(
                    tx,
                    operation.id,
                    savedWorkspace?.createdAt,
                );
                const readOnlyBuild =
                    operation.kind === "build"
                        ? await hasReadOnlyExecutionFacts(tx, operation.id)
                        : false;
                const canPause =
                    operation.status === "pausing" &&
                    (operation.kind === "plan" ||
                        readOnlyBuild ||
                        (Boolean(savedWorkspace) && snapshotCoversWrites));
                const nextStatus =
                    operation.status === "cancelling"
                        ? "cancelled"
                        : canPause
                          ? "paused"
                          : "failed";
                const isTerminal = nextStatus === "cancelled" || nextStatus === "failed";
                await tx
                    .update(projectOperations)
                    .set({
                        status: nextStatus,
                        errorCode: nextStatus === "failed" ? "INTERNAL_ERROR" : null,
                        workerId: null,
                        workerLeaseExpiresAt: null,
                        budgetSnapshot: closeRunClock(now),
                        phase: null,
                        ...(isTerminal ? { finishedAt: now } : {}),
                        updatedAt: now,
                    })
                    .where(eq(projectOperations.id, operation.id));
                await closeRemainingOperationTasks(
                    tx,
                    operation.id,
                    nextStatus === "cancelled" ? "cancelled" : "failed",
                    now,
                );
                if (isTerminal) {
                    await cancelUnresolvedInstructions(tx, operation.id, now);
                    await closeUnresolvedToolsForTerminalOperation(tx, operation.id, now);
                }
                const [project] = await tx
                    .select({ publicId: projects.publicId })
                    .from(projects)
                    .where(eq(projects.id, operation.projectId));
                await appendOperationEvent(tx, {
                    projectId: operation.projectId,
                    projectPublicId: project!.publicId,
                    operationId: operation.id,
                    operationPublicId: operation.publicId,
                    visibility: "user",
                    eventType: "operation.status_changed",
                    payload: {
                        operationId: operation.publicId,
                        kind: operation.kind,
                        status: nextStatus,
                        phase: null,
                        ...(nextStatus === "failed"
                            ? {
                                  errorCode: "INTERNAL_ERROR",
                                  finishedAt: now.toISOString(),
                              }
                            : {}),
                    },
                });
                return true;
            }
            const snapshotCoversWrites = await snapshotCoversSandboxWrites(
                tx,
                operation.id,
                savedWorkspace?.createdAt,
            );
            const [unresolved] = await tx
                .select({ id: agentToolCalls.id })
                .from(agentToolCalls)
                .where(
                    and(
                        eq(agentToolCalls.operationId, operation.id),
                        ne(agentToolCalls.sideEffectLevel, "read_only"),
                        inArray(agentToolCalls.status, ["running", "unknown"]),
                    ),
                )
                .limit(1);
            const dispatchedImage = await hasDispatchedImageGeneration(tx, operation.id);
            const readOnlyBuild =
                operation.kind === "build"
                    ? await hasReadOnlyExecutionFacts(tx, operation.id)
                    : false;
            const canResume =
                !unresolved &&
                !dispatchedImage &&
                (operation.kind === "plan" ||
                    readOnlyBuild ||
                    (Boolean(savedWorkspace) && snapshotCoversWrites));
            const nextStatus = canResume ? "preparing" : "failed";
            await closeRemainingOperationTasks(tx, operation.id, "failed", now);
            await tx
                .update(projectOperations)
                .set({
                    status: nextStatus,
                    errorCode: canResume ? null : "INTERNAL_ERROR",
                    phase: null,
                    finishedAt: canResume ? null : now,
                    workerId: null,
                    workerLeaseExpiresAt: null,
                    budgetSnapshot: closeRunClock(now),
                    updatedAt: now,
                })
                .where(
                    and(
                        eq(projectOperations.id, operation.id),
                        eq(projectOperations.status, "running"),
                    ),
                );
            if (!canResume) {
                await cancelUnresolvedInstructions(tx, operation.id, now);
                await closeUnresolvedToolsForTerminalOperation(tx, operation.id, now);
            }
            const [project] = await tx
                .select({ publicId: projects.publicId })
                .from(projects)
                .where(eq(projects.id, operation.projectId));
            await appendOperationEvent(tx, {
                projectId: operation.projectId,
                projectPublicId: project!.publicId,
                operationId: operation.id,
                operationPublicId: operation.publicId,
                visibility: "user",
                eventType: "operation.status_changed",
                payload: {
                    operationId: operation.publicId,
                    kind: operation.kind,
                    status: nextStatus,
                    phase: null,
                    ...(canResume
                        ? {}
                        : {
                              errorCode: "INTERNAL_ERROR",
                              finishedAt: now.toISOString(),
                          }),
                },
            });
            if (canResume) {
                await tx.insert(outboxEvents).values({
                    eventId: nanoid(24),
                    aggregateType: "project_operation",
                    aggregateId: operation.id,
                    topic: "queue:agent-execution",
                    eventType: "operation.recovered",
                    payload: {
                        projectPublicId: project!.publicId,
                        operationPublicId: operation.publicId,
                    },
                });
            }
            return true;
        });
        if (didRecover) recovered += 1;
    }
    return recovered;
}

export async function closeTerminalInFlightModelRequests(
    db: AppDatabase,
    operationId: bigint,
    operationKind: string,
    expectedWorkerId?: string,
): Promise<void> {
    await db.transaction(async (tx) => {
        const [operation] = await tx
            .select({ id: projectOperations.id, workerId: projectOperations.workerId })
            .from(projectOperations)
            .where(eq(projectOperations.id, operationId))
            .for("update");
        if (!operation) return;
        if (expectedWorkerId !== undefined && operation.workerId !== expectedWorkerId) return;
        await closeInterruptedModelRequests(tx, { operationId, operationKind }, new Date());
    });
}

export async function closeUnresolvedToolsIfTerminal(
    db: AppDatabase,
    operationId: bigint,
): Promise<void> {
    await db.transaction(async (tx) => {
        const [operation] = await tx
            .select({ status: projectOperations.status })
            .from(projectOperations)
            .where(eq(projectOperations.id, operationId))
            .for("update");
        if (!operation || (operation.status !== "failed" && operation.status !== "cancelled"))
            return;
        await closeUnresolvedToolsForTerminalOperation(tx, operationId, new Date());
    });
}
