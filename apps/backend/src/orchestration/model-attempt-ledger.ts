import { activeTimeUsed, currentRunBudget, durationLimitError } from "./run-budget.js";
import { and, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
    ProviderRequestError,
    type ModelCompletionRequest,
    type ModelCompletionResult,
} from "../agents/model-gateway.js";
import { AppError } from "../domains/errors.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../infrastructure/db/tx.js";
import {
    modelRequests,
    operationUsageSummaries,
    projectOperations,
    usageReservations,
} from "../infrastructure/db/schema/index.js";
import { assertExecutionFence, assertOperationClaim } from "./execution-fence.js";
import type { LoadedOpContext } from "./operation-loop.js";

type AttemptTracker = NonNullable<ModelCompletionRequest["trackAttempt"]>;
type AttemptSettlement = Awaited<ReturnType<AttemptTracker>>;

export interface ModelRequestCeilings {
    readonly plan: number;
    readonly build: number;
}

export const DEFAULT_MODEL_REQUEST_CEILINGS: ModelRequestCeilings = {
    plan: 15,
    build: 60,
};

interface AttemptScope {
    readonly db: AppDatabase;
    readonly ctx: LoadedOpContext;
    readonly purpose: ModelCompletionRequest["purpose"];
    readonly taskId?: bigint;
    readonly executionId?: bigint;
    readonly epochId?: bigint;
    readonly requestCeilings?: ModelRequestCeilings;
}

export const runCostSql = sql`coalesce(sum(case when ${usageReservations.status} = 'settled'
                then ${usageReservations.settledCost} when ${usageReservations.status} in ('reserved', 'pending_reconciliation')
                then ${usageReservations.reservedCost} else ${modelRequests.costAmount} end), 0)`;
const totalCost = runCostSql;

export async function readRunUsage(db: AppDatabase, operationId: bigint) {
    const [usage] = await db
        .select({
            total: sql<string>`(${totalCost})::text`,
            count: sql<number>`(count(*) filter (
            where ${modelRequests.errorCode} is distinct from 'REQUEST_NOT_DISPATCHED'
        ))::int`,
        })
        .from(modelRequests)
        .leftJoin(usageReservations, eq(usageReservations.modelRequestId, modelRequests.id))
        .where(eq(modelRequests.operationId, operationId));
    return { cost: Number(usage?.total ?? "0"), requests: usage?.count ?? 0 };
}

export function ensureRunBudget(
    cap: unknown,
    kind: string,
    used: { count: number; total: string; costExceeded: boolean } | undefined,
    reserved: string,
    ceilings: ModelRequestCeilings = DEFAULT_MODEL_REQUEST_CEILINGS,
) {
    const ceiling = kind === "plan" ? ceilings.plan : ceilings.build;
    const requests = used?.count ?? 0;
    const requestLimit = requests >= ceiling;
    if (!requestLimit && !used?.costExceeded) return;

    throw new AppError({
        statusCode: 422,
        code: "BUDGET_EXCEEDED",
        message: requestLimit
            ? "Run model request limit reached."
            : "Run model cost limit cannot cover the next request.",
        details: {
            reason: requestLimit ? "RUN_REQUEST_SAFETY_LIMIT" : "RUN_COST_LIMIT",
            requests,
            request_limit: ceiling,
            budget_used_usd: used?.total ?? "0",
            next_reservation_usd: reserved,
            cost_limit_usd: cap,
        },
    });
}

export function trackModelAttempt(scope: AttemptScope): AttemptTracker {
    return async (endpoint, budget) => {
        const { db, ctx } = scope;
        const startedAt = new Date();
        const pricing = endpoint.pricingPerMillion;
        const inputRate = String(pricing.inputPerMillionUsd);
        const cacheRate = String(pricing.cacheReadPerMillionUsd);
        const cacheWriteRate = String(pricing.cacheWritePerMillionUsd ?? 0);
        const outputRate = String(pricing.outputPerMillionUsd);
        const estimatedReservation = sql`ceil(100 * (
            ${budget.estimatedTokens}::numeric * (greatest(${inputRate}::numeric, ${cacheRate}::numeric) + ${cacheWriteRate}::numeric)
            + ${budget.outputReserve}::numeric * ${outputRate}::numeric
        )) / 100000000`;
        const attempt = await db.transaction(async (tx) => {
            const [operation] = await tx
                .select()
                .from(projectOperations)
                .where(eq(projectOperations.id, ctx.operation.id))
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
            await assertOperationClaim(tx, operation.id, ctx.workerId);
            const policy = currentRunBudget(operation.budgetSnapshot);
            if (policy && activeTimeUsed(policy) >= policy.duration_limit_ms) {
                throw durationLimitError(policy);
            }
            const cap = (operation.budgetSnapshot as { max_cost?: unknown } | null)?.max_cost;
            const costLimit = typeof cap === "number" ? String(cap) : null;
            const [used] = await tx
                .select({
                    count: sql<number>`(count(*) filter (where ${modelRequests.errorCode} is distinct from 'REQUEST_NOT_DISPATCHED'))::int`,
                    total: sql<string>`(${totalCost})::text`,
                    reserved: sql<string>`(${estimatedReservation})::text`,
                    costExceeded: sql<boolean>`coalesce(${totalCost} + ${estimatedReservation} > ${costLimit}::numeric, false)`,
                })
                .from(modelRequests)
                .leftJoin(usageReservations, eq(usageReservations.modelRequestId, modelRequests.id))
                .where(eq(modelRequests.operationId, operation.id));
            const reserved = used!.reserved;
            ensureRunBudget(
                cap,
                operation.kind,
                used,
                reserved,
                policy
                    ? { plan: policy.request_limit, build: policy.request_limit }
                    : scope.requestCeilings,
            );
            const [request] = await tx
                .insert(modelRequests)
                .values({
                    publicId: nanoid(21),
                    workspaceId: ctx.project.workspaceId,
                    projectId: ctx.project.id,
                    operationId: operation.id,
                    taskId: scope.taskId,
                    executionId: scope.executionId,
                    epochId: scope.epochId,
                    purpose: scope.purpose === "impactAnalysis" ? "impact_analysis" : scope.purpose,
                    provider: endpoint.provider,
                    endpointId: endpoint.id,
                    modelName: endpoint.modelName,
                    pricingSnapshot: endpoint.pricingPerMillion,
                    startedAt,
                })
                .returning({ id: modelRequests.id });
            const [reservation] = await tx
                .insert(usageReservations)
                .values({
                    projectId: ctx.project.id,
                    operationId: operation.id,
                    executionId: scope.executionId,
                    modelRequestId: request!.id,
                    reservedCost: reserved,
                    reservedTokens: BigInt(budget.estimatedTokens + budget.outputReserve),
                    expiresAt: new Date(startedAt.getTime() + 600_000),
                })
                .returning({ id: usageReservations.id });
            return { requestId: request!.id, reservationId: reservation!.id };
        });
        return settleAttempt(scope, { ...attempt, startedAt });
    };
}

function settleAttempt(
    scope: AttemptScope,
    attempt: { requestId: bigint; reservationId: bigint; startedAt: Date },
): AttemptSettlement {
    return async (result, error, dispatched = true) => {
        const usage = result?.usage;
        const reported = usage?.usage_source === "reported";
        const providerError = error instanceof ProviderRequestError ? error : null;
        const rejected =
            !dispatched ||
            (!result &&
                providerError?.statusCode !== undefined &&
                providerError.statusCode >= 400 &&
                providerError.statusCode !== 408 &&
                providerError.statusCode < 500);
        const pending = !reported && !rejected;
        const failed =
            !result || result.finishReason === "length" || result.finishReason === "content_filter";
        const now = new Date();
        const cost = reported ? usage.cost_usd.toFixed(8) : null;
        await scope.db.transaction(async (tx) => {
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
            const recoveryClosed =
                current.status === "timeout" && current.errorCode === "EXECUTION_INTERRUPTED";
            const reservationOpen = reservation
                ? reservation.status === "reserved" ||
                  (reservation.status === "pending_reconciliation" && reported)
                : current.status === "in_flight" || ((reported || rejected) && recoveryClosed);
            const canSettle = reservationOpen;
            if (!canSettle) return;
            const countRequest = dispatched && current.status === "in_flight";
            const [updated] = await tx
                .update(modelRequests)
                .set({
                    status: !dispatched
                        ? "cancelled"
                        : pending && !result
                          ? "timeout"
                          : failed
                            ? "failed"
                            : "succeeded",
                    usageSource: reported ? "reported" : "unknown",
                    errorCode: failed
                        ? !dispatched
                            ? "REQUEST_NOT_DISPATCHED"
                            : (providerError?.operationErrorCode ??
                              (providerError?.statusCode
                                  ? `HTTP_${providerError.statusCode}`
                                  : "STREAM_INTERRUPTED"))
                        : null,
                    totalInputTokens: reported ? BigInt(usage.total_input_tokens) : null,
                    uncachedInputTokens: reported ? BigInt(usage.uncached_input_tokens) : null,
                    cacheReadTokens: reported ? BigInt(usage.cache_read_tokens) : null,
                    cacheWriteTokens: reported ? BigInt(usage.cache_write_tokens) : null,
                    outputTokens: reported ? BigInt(usage.output_tokens) : null,
                    reasoningTokens:
                        reported && usage.reasoning_tokens !== null
                            ? BigInt(usage.reasoning_tokens)
                            : null,
                    costAmount: cost,
                    durationMs: BigInt(now.getTime() - attempt.startedAt.getTime()),
                    finishedAt: now,
                })
                .where(eq(modelRequests.id, attempt.requestId))
                .returning({ id: modelRequests.id });
            if (!updated) return;
            await tx
                .update(usageReservations)
                .set({
                    status: reported ? "settled" : rejected ? "released" : "pending_reconciliation",
                    settledCost: cost,
                    updatedAt: now,
                })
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
            await accumulateUsage(tx, scope, {
                failed,
                now,
                result: reported ? result : null,
                pending: Boolean(remainingPending),
                countRequest,
            });
        });
    };
}

async function accumulateUsage(
    tx: DatabaseTransaction,
    { ctx }: AttemptScope,
    outcome: {
        failed: boolean;
        now: Date;
        result: ModelCompletionResult | null;
        pending: boolean;
        countRequest: boolean;
    },
) {
    const usage = outcome.result?.usage;
    const row = {
        workspaceId: ctx.project.workspaceId,
        projectId: ctx.project.id,
        operationId: ctx.operation.id,
        operationKind: ctx.operation.kind,
        requestCount: outcome.countRequest ? 1 : 0,
        failedRequestCount: outcome.countRequest && outcome.failed ? 1 : 0,
        totalInputTokens: BigInt(usage?.total_input_tokens ?? 0),
        cacheReadTokens: BigInt(usage?.cache_read_tokens ?? 0),
        cacheWriteTokens: BigInt(usage?.cache_write_tokens ?? 0),
        outputTokens: BigInt(usage?.output_tokens ?? 0),
        reasoningTokens: BigInt(usage?.reasoning_tokens ?? 0),
        totalCost: (usage?.cost_usd ?? 0).toFixed(8),
        hasUnknownUsage: outcome.pending,
        hasPendingReconciliation: outcome.pending,
        updatedAt: outcome.now,
    };
    const summary = operationUsageSummaries;
    await tx
        .insert(summary)
        .values(row)
        .onConflictDoUpdate({
            target: summary.operationId,
            set: {
                requestCount: sql`${summary.requestCount} + ${row.requestCount}`,
                failedRequestCount: sql`${summary.failedRequestCount} + ${row.failedRequestCount}`,
                totalInputTokens: sql`${summary.totalInputTokens} + ${row.totalInputTokens}`,
                cacheReadTokens: sql`${summary.cacheReadTokens} + ${row.cacheReadTokens}`,
                cacheWriteTokens: sql`${summary.cacheWriteTokens} + ${row.cacheWriteTokens}`,
                outputTokens: sql`${summary.outputTokens} + ${row.outputTokens}`,
                reasoningTokens: sql`${summary.reasoningTokens} + ${row.reasoningTokens}`,
                totalCost: sql`${summary.totalCost} + ${row.totalCost}::numeric`,
                hasUnknownUsage: row.hasUnknownUsage,
                hasPendingReconciliation: row.hasPendingReconciliation,
                updatedAt: row.updatedAt,
            },
        });
}
