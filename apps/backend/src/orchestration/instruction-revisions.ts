import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { DatabaseTransaction } from "../infrastructure/db/tx.js";
import { appendCancelledInstructionReceipts } from "./instruction-cancel-receipt.js";
import {
    agentExecutions,
    agentSteps,
    agentTasks,
    conversations,
    deliveryCandidates,
    operationInstructions,
    operationInteractions,
    projectOperations,
} from "../infrastructure/db/schema/index.js";

export async function advanceInstructionRevision(
    tx: DatabaseTransaction,
    op: typeof projectOperations.$inferSelect,
    now: Date,
    continuingTaskId?: bigint,
): Promise<number> {
    const inputRevision = op.inputRevision + 1;
    await tx
        .update(projectOperations)
        .set({ inputRevision, updatedAt: now })
        .where(eq(projectOperations.id, op.id));
    await supersedeOpenTasksForRevision(tx, op.id, inputRevision, continuingTaskId, now);
    await tx
        .update(deliveryCandidates)
        .set({
            status: sql`case when ${deliveryCandidates.status} = 'ready' then 'superseded' else 'discarded' end`,
            updatedAt: now,
        })
        .where(
            and(
                eq(deliveryCandidates.operationId, op.id),
                inArray(deliveryCandidates.status, ["created", "building", "verifying", "ready"]),
            ),
        );
    return inputRevision;
}

async function supersedeOpenTasksForRevision(
    tx: DatabaseTransaction,
    runId: bigint,
    inputRevision: number,
    continuingTaskId: bigint | undefined,
    now: Date,
) {
    const cancelled = await tx
        .update(agentTasks)
        .set({ status: "cancelled", finishedAt: now, updatedAt: now })
        .where(
            and(
                eq(agentTasks.runId, runId),
                inArray(agentTasks.status, [
                    "pending",
                    "ready",
                    "blocked",
                    "running",
                    "waiting_for_user",
                ]),
                continuingTaskId === undefined ? undefined : ne(agentTasks.id, continuingTaskId),
            ),
        )
        .returning({ id: agentTasks.id });
    if (cancelled.length > 0) {
        await closeCancelledTaskRuns(
            tx,
            cancelled.map((task) => task.id),
            now,
        );
    }
    if (continuingTaskId !== undefined) {
        await tx
            .update(agentTasks)
            .set({ inputRevision, updatedAt: now })
            .where(and(eq(agentTasks.id, continuingTaskId), eq(agentTasks.runId, runId)));
    }
}

async function closeCancelledTaskRuns(tx: DatabaseTransaction, taskIds: bigint[], now: Date) {
    await tx
        .update(agentSteps)
        .set({ status: "cancelled", finishedAt: now })
        .where(and(inArray(agentSteps.taskId, taskIds), eq(agentSteps.status, "running")));
    await tx
        .update(agentExecutions)
        .set({
            status: "cancelled",
            finishedAt: now,
            updatedAt: now,
            leaseGeneration: sql`${agentExecutions.leaseGeneration} + 1`,
        })
        .where(
            and(
                inArray(agentExecutions.taskId, taskIds),
                inArray(agentExecutions.status, ["created", "running"]),
            ),
        );
}

export async function lockInstructionConversations(
    tx: DatabaseTransaction,
    operationId: bigint,
): Promise<void> {
    const rows = await tx
        .select({ id: operationInstructions.conversationId })
        .from(operationInstructions)
        .where(eq(operationInstructions.operationId, operationId))
        .orderBy(asc(operationInstructions.conversationId));
    for (const id of [...new Set(rows.map((row) => row.id))]) {
        await tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(eq(conversations.id, id))
            .for("update");
    }
}

export async function cancelUnresolvedInstructions(
    tx: DatabaseTransaction,
    operationId: bigint,
    now: Date,
) {
    await lockInstructionConversations(tx, operationId);
    const cancelled = await tx
        .update(operationInstructions)
        .set({ status: "cancelled", updatedAt: now })
        .where(
            and(
                eq(operationInstructions.operationId, operationId),
                inArray(operationInstructions.status, [
                    "pending",
                    "evaluating",
                    "awaiting_confirmation",
                ]),
            ),
        )
        .returning({
            conversationId: operationInstructions.conversationId,
            projectId: operationInstructions.projectId,
        });
    await tx
        .update(operationInteractions)
        .set({ status: "cancelled", resolvedAt: now, updatedAt: now })
        .where(
            and(
                eq(operationInteractions.operationId, operationId),
                eq(operationInteractions.kind, "scope_change_confirmation"),
                eq(operationInteractions.status, "pending"),
            ),
        );
    await appendCancelledInstructionReceipts(tx, cancelled, operationId, now);
}
