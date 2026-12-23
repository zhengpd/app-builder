import { and, eq, gt, inArray, isNull, lt, or } from "drizzle-orm";
import {
    agentExecutions,
    agentTasks,
    projectOperations,
} from "../infrastructure/db/schema/index.js";
import type { DatabaseExecutor } from "../infrastructure/db/tx.js";

import { closeRunClock, openRunClock, type RunBudgetSnapshot } from "./run-budget.js";

export class ExecutionLeaseLost extends Error {
    constructor() {
        super("The operation execution lease is no longer active.");
    }
}

export async function assertExecutionFence(
    db: DatabaseExecutor,
    operationId: bigint,
    executionId: bigint,
): Promise<void> {
    const now = new Date();
    const [operation] = await db
        .select({
            workerId: projectOperations.workerId,
            leaseExpiresAt: projectOperations.workerLeaseExpiresAt,
        })
        .from(projectOperations)
        .where(eq(projectOperations.id, operationId))
        .for("update");
    if (!operation) throw new ExecutionLeaseLost();
    const [candidate] = await db
        .select({ taskId: agentExecutions.taskId })
        .from(agentExecutions)
        .where(and(eq(agentExecutions.id, executionId), eq(agentExecutions.runId, operationId)))
        .limit(1);
    if (!candidate) throw new ExecutionLeaseLost();
    const [task] = await db
        .select({ currentExecutionId: agentTasks.currentExecutionId })
        .from(agentTasks)
        .where(eq(agentTasks.id, candidate.taskId))
        .for("update");
    const [execution] = await db
        .select({ workerId: agentExecutions.workerId })
        .from(agentExecutions)
        .where(
            and(
                eq(agentExecutions.id, executionId),
                eq(agentExecutions.status, "running"),
                eq(agentExecutions.leaseGeneration, 1n),
                gt(agentExecutions.leaseExpiresAt, now),
            ),
        )
        .for("update");
    if (!task || task.currentExecutionId !== executionId || !execution) {
        throw new ExecutionLeaseLost();
    }
    const unclaimedLegacy = operation.workerId === null && execution.workerId === null;
    const ownedClaim =
        operation.workerId !== null &&
        operation.workerId === execution.workerId &&
        operation.leaseExpiresAt !== null &&
        operation.leaseExpiresAt.getTime() > now.getTime();
    if (!unclaimedLegacy && !ownedClaim) throw new ExecutionLeaseLost();
}

export async function assertOperationClaim(
    db: DatabaseExecutor,
    operationId: bigint,
    workerId: string | undefined,
): Promise<void> {
    if (workerId === undefined) return;
    const [row] = await db
        .select({ id: projectOperations.id })
        .from(projectOperations)
        .where(
            and(
                eq(projectOperations.id, operationId),
                eq(projectOperations.workerId, workerId),
                gt(projectOperations.workerLeaseExpiresAt, new Date()),
            ),
        )
        .for("update");
    if (!row) throw new ExecutionLeaseLost();
}

export async function renewExecutionLease(
    db: DatabaseExecutor,
    executionId: bigint,
): Promise<void> {
    const now = new Date();
    await db
        .update(agentExecutions)
        .set({ heartbeatAt: now, leaseExpiresAt: new Date(now.getTime() + 60_000) })
        .where(
            and(
                eq(agentExecutions.id, executionId),
                eq(agentExecutions.status, "running"),
                eq(agentExecutions.leaseGeneration, 1n),
                gt(agentExecutions.leaseExpiresAt, now),
            ),
        );
}

const OPERATION_LEASE_TTL_MS = 60_000;

export async function claimOperationWorker(
    db: DatabaseExecutor,
    operationId: bigint,
    workerId: string,
    budget?: RunBudgetSnapshot,
): Promise<boolean> {
    const now = new Date();
    const [claimed] = await db
        .update(projectOperations)
        .set({
            workerId,
            budgetSnapshot: openRunClock(now, budget),
            workerLeaseExpiresAt: new Date(now.getTime() + OPERATION_LEASE_TTL_MS),
            updatedAt: now,
        })
        .where(
            and(
                eq(projectOperations.id, operationId),
                inArray(projectOperations.status, ["queued", "preparing"]),
                or(
                    isNull(projectOperations.workerId),
                    lt(projectOperations.workerLeaseExpiresAt, now),
                    isNull(projectOperations.workerLeaseExpiresAt),
                ),
            ),
        )
        .returning({ id: projectOperations.id });
    return Boolean(claimed);
}

export async function renewOperationLease(
    db: DatabaseExecutor,
    operationId: bigint,
    workerId: string,
): Promise<boolean> {
    const now = new Date();
    const [renewed] = await db
        .update(projectOperations)
        .set({
            workerLeaseExpiresAt: new Date(now.getTime() + OPERATION_LEASE_TTL_MS),
            updatedAt: now,
        })
        .where(
            and(
                eq(projectOperations.id, operationId),
                eq(projectOperations.workerId, workerId),
                gt(projectOperations.workerLeaseExpiresAt, now),
            ),
        )
        .returning({ id: projectOperations.id });
    return Boolean(renewed);
}

export async function releaseOperationWorker(
    db: DatabaseExecutor,
    operationId: bigint,
    workerId: string,
): Promise<void> {
    const now = new Date();
    await db
        .update(projectOperations)
        .set({
            workerId: null,
            workerLeaseExpiresAt: null,
            budgetSnapshot: closeRunClock(now),
            updatedAt: now,
        })
        .where(
            and(eq(projectOperations.id, operationId), eq(projectOperations.workerId, workerId)),
        );
}
