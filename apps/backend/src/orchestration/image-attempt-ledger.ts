import { and, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { ImageAttemptTracker, ImageGenerationResult } from "../agents/image-gateway.js";
import { ProviderRequestError } from "../agents/model-gateway.js";
import { AppError } from "../domains/errors.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    modelRequests,
    operationUsageSummaries,
    projectOperations,
    usageReservations,
} from "../infrastructure/db/schema/index.js";
import type { DatabaseExecutor, DatabaseTransaction } from "../infrastructure/db/tx.js";
import { assertExecutionFence, assertOperationClaim } from "./execution-fence.js";
import {
    DEFAULT_MODEL_REQUEST_CEILINGS,
    ensureRunBudget,
    runCostSql,
    type ModelRequestCeilings,
} from "./model-attempt-ledger.js";
import type { LoadedOpContext } from "./operation-loop.js";
import { activeTimeUsed, currentRunBudget, durationLimitError } from "./run-budget.js";

export interface ImageAttemptScope {
    readonly db: AppDatabase;
    readonly ctx: LoadedOpContext;
    readonly taskId?: bigint;
    readonly executionId?: bigint;
    readonly requestCeilings?: ModelRequestCeilings;
}

// Contract: [Model Gateway 与上下文压缩实施契约](spec/code/model-context.md#2-原子预算预留与-deepseek-用量归一化) — 已派发外部付费生图严禁自动静默重放。
export async function hasDispatchedImageGeneration(
    tx: DatabaseExecutor,
    operationId: bigint,
): Promise<boolean> {
    const [row] = await tx
        .select({ id: modelRequests.id })
        .from(modelRequests)
        .where(
            and(
                eq(modelRequests.operationId, operationId),
                eq(modelRequests.purpose, "image_generation"),
                sql`${modelRequests.errorCode} is distinct from 'REQUEST_NOT_DISPATCHED'`,
            ),
        )
        .limit(1);
    return Boolean(row);
}

async function assertImageBudgetHeadroom(
    tx: DatabaseTransaction,
    scope: ImageAttemptScope,
    operation: typeof projectOperations.$inferSelect,
    reserved: string,
): Promise<void> {
    const policy = currentRunBudget(operation.budgetSnapshot);
    if (policy && activeTimeUsed(policy) >= policy.duration_limit_ms) {
        throw durationLimitError(policy);
    }
    const cap = (operation.budgetSnapshot as { max_cost?: unknown } | null)?.max_cost;
    const costLimit = typeof cap === "number" ? String(cap) : null;
    const [used] = await tx
        .select({
            count: sql<number>`(count(*) filter (where ${modelRequests.errorCode} is distinct from 'REQUEST_NOT_DISPATCHED'))::int`,
            total: sql<string>`(${runCostSql})::text`,
            costExceeded: sql<boolean>`coalesce(${runCostSql} + ${reserved}::numeric > ${costLimit}::numeric, false)`,
        })
        .from(modelRequests)
        .leftJoin(usageReservations, eq(usageReservations.modelRequestId, modelRequests.id))
        .where(eq(modelRequests.operationId, operation.id));
    ensureRunBudget(
        cap,
        operation.kind,
        used,
        reserved,
        policy
            ? { plan: policy.request_limit, build: policy.request_limit }
            : (scope.requestCeilings ?? DEFAULT_MODEL_REQUEST_CEILINGS),
    );
}

async function reserveImageBudgetTx(
    tx: DatabaseTransaction,
    scope: ImageAttemptScope,
    endpoint: Parameters<ImageAttemptTracker>[0],
    reserved: string,
    startedAt: Date,
): Promise<{ requestId: bigint; reservationId: bigint }> {
    const [operation] = await tx
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.id, scope.ctx.operation.id))
        .for("update");
    if (operation?.status !== "running") {
        throw new AppError({
            statusCode: 409,
            code: "PROJECT_WRITE_LOCKED",
            message: "The operation is no longer running.",
        });
    }
    if (scope.executionId !== undefined) {
        await assertExecutionFence(tx, operation.id, scope.executionId);
    }
    await assertOperationClaim(tx, operation.id, scope.ctx.workerId);
    await assertImageBudgetHeadroom(tx, scope, operation, reserved);
    const [request] = await tx
        .insert(modelRequests)
        .values({
            publicId: nanoid(21),
            workspaceId: scope.ctx.project.workspaceId,
            projectId: scope.ctx.project.id,
            operationId: operation.id,
            taskId: scope.taskId,
            executionId: scope.executionId,
            purpose: "image_generation",
            provider: endpoint.provider,
            endpointId: endpoint.id,
            modelName: endpoint.modelName,
            pricingSnapshot: {
                currency: "USD",
                pricePerImageUsd: endpoint.pricePerImageUsd,
            },
            startedAt,
        })
        .returning({ id: modelRequests.id });
    const [reservation] = await tx
        .insert(usageReservations)
        .values({
            projectId: scope.ctx.project.id,
            operationId: operation.id,
            executionId: scope.executionId,
            modelRequestId: request!.id,
            reservedCost: reserved,
            reservedTokens: 0n,
            expiresAt: new Date(startedAt.getTime() + 600_000),
        })
        .returning({ id: usageReservations.id });
    return { requestId: request!.id, reservationId: reservation!.id };
}

export function trackImageAttempt(scope: ImageAttemptScope): ImageAttemptTracker {
    return async (endpoint, reservedCostUsd) => {
        const startedAt = new Date();
        const reserved = Math.max(0, reservedCostUsd).toFixed(8);
        const attempt = await scope.db.transaction((tx) =>
            reserveImageBudgetTx(tx, scope, endpoint, reserved, startedAt),
        );
        return settleImageAttempt(scope, { ...attempt, startedAt });
    };
}

function classifyImageSettlement(
    result: ImageGenerationResult | null,
    error: unknown,
    dispatched: boolean,
) {
    const providerError = error instanceof ProviderRequestError ? error : null;
    const rejected =
        !dispatched ||
        (!result &&
            providerError?.statusCode !== undefined &&
            providerError.statusCode >= 400 &&
            providerError.statusCode !== 408 &&
            providerError.statusCode < 500);
    const pending = !result && !rejected;
    const status = !dispatched
        ? "cancelled"
        : pending
          ? "timeout"
          : !result
            ? "failed"
            : "succeeded";
    const errorCode = !result
        ? !dispatched
            ? "REQUEST_NOT_DISPATCHED"
            : (providerError?.operationErrorCode ??
              (providerError?.statusCode
                  ? `HTTP_${providerError.statusCode}`
                  : "IMAGE_GENERATION_FAILED"))
        : null;
    const reservationStatus = result ? "settled" : rejected ? "released" : "pending_reconciliation";
    return { status, errorCode, reservationStatus, rejected };
}

function canSettleImageReservation(
    current: { status: string; errorCode: string | null },
    reservation: { status: string } | undefined,
    reported: boolean,
    rejected: boolean,
): boolean {
    if (reservation) {
        return (
            reservation.status === "reserved" ||
            (reservation.status === "pending_reconciliation" && reported)
        );
    }
    const recoveryClosed =
        current.status === "timeout" && current.errorCode === "EXECUTION_INTERRUPTED";
    return current.status === "in_flight" || ((reported || rejected) && recoveryClosed);
}

async function applyImageSettlementTx(
    tx: DatabaseTransaction,
    scope: ImageAttemptScope,
    attempt: { requestId: bigint; reservationId: bigint; startedAt: Date },
    result: ImageGenerationResult | null,
    error: unknown,
    dispatched: boolean,
): Promise<void> {
    const now = new Date();
    const settled = classifyImageSettlement(result, error, dispatched);
    const cost = result ? result.costUsd.toFixed(8) : null;
    const [operation] = await tx
        .select({ id: projectOperations.id })
        .from(projectOperations)
        .where(eq(projectOperations.id, scope.ctx.operation.id))
        .for("update");
    if (!operation) return;
    const [current] = await tx
        .select({ status: modelRequests.status, errorCode: modelRequests.errorCode })
        .from(modelRequests)
        .where(eq(modelRequests.id, attempt.requestId))
        .for("update");
    if (!current) return;
    const [reservation] = await tx
        .select({ status: usageReservations.status })
        .from(usageReservations)
        .where(eq(usageReservations.id, attempt.reservationId))
        .for("update");
    if (!canSettleImageReservation(current, reservation, result !== null, settled.rejected)) return;
    const countRequest = dispatched && current.status === "in_flight";
    await tx
        .update(modelRequests)
        .set({
            status: settled.status,
            usageSource: result ? "reported" : "unknown",
            errorCode: settled.errorCode,
            providerRequestId: result?.providerRequestId ?? null,
            providerUsageRaw: result?.rawUsage ?? null,
            costAmount: cost,
            durationMs: BigInt(now.getTime() - attempt.startedAt.getTime()),
            finishedAt: now,
        })
        .where(eq(modelRequests.id, attempt.requestId));
    await tx
        .update(usageReservations)
        .set({ status: settled.reservationStatus, settledCost: cost, updatedAt: now })
        .where(eq(usageReservations.id, attempt.reservationId));
    const [remainingPending] = await tx
        .select({ id: usageReservations.id })
        .from(usageReservations)
        .where(
            and(
                eq(usageReservations.operationId, scope.ctx.operation.id),
                eq(usageReservations.status, "pending_reconciliation"),
            ),
        )
        .limit(1);
    await accumulateImageUsage(tx, scope.ctx, {
        failed: !result,
        now,
        costUsd: result?.costUsd ?? 0,
        pending: Boolean(remainingPending),
        countRequest,
    });
}

function settleImageAttempt(
    scope: ImageAttemptScope,
    attempt: { requestId: bigint; reservationId: bigint; startedAt: Date },
) {
    return async (result: ImageGenerationResult | null, error?: unknown, dispatched = true) => {
        await scope.db.transaction((tx) =>
            applyImageSettlementTx(tx, scope, attempt, result, error, dispatched),
        );
    };
}

async function accumulateImageUsage(
    tx: DatabaseTransaction,
    ctx: LoadedOpContext,
    outcome: {
        failed: boolean;
        now: Date;
        costUsd: number;
        pending: boolean;
        countRequest: boolean;
    },
) {
    const summary = operationUsageSummaries;
    const costStr = outcome.costUsd.toFixed(8);
    const reqCount = outcome.countRequest ? 1 : 0;
    const failCount = outcome.countRequest && outcome.failed ? 1 : 0;
    await tx
        .insert(summary)
        .values({
            workspaceId: ctx.project.workspaceId,
            projectId: ctx.project.id,
            operationId: ctx.operation.id,
            operationKind: ctx.operation.kind,
            requestCount: reqCount,
            failedRequestCount: failCount,
            totalCost: costStr,
            hasUnknownUsage: outcome.pending,
            hasPendingReconciliation: outcome.pending,
            updatedAt: outcome.now,
        })
        .onConflictDoUpdate({
            target: summary.operationId,
            set: {
                requestCount: sql`${summary.requestCount} + ${reqCount}`,
                failedRequestCount: sql`${summary.failedRequestCount} + ${failCount}`,
                totalCost: sql`${summary.totalCost} + ${costStr}::numeric`,
                hasUnknownUsage: outcome.pending,
                hasPendingReconciliation: outcome.pending,
                updatedAt: outcome.now,
            },
        });
}
