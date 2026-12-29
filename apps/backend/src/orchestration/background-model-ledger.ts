import { and, eq, gt, gte, isNotNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
    ProviderRequestError,
    type ModelCompletionRequest,
    type ModelCompletionResult,
    type ModelEndpointConfig,
} from "../agents/model-gateway.js";
import type { BackendEnv } from "../config/env.js";
import { AppError } from "../domains/errors.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../infrastructure/db/tx.js";
import {
    modelRequests,
    operationUsageSummaries,
    usageReservations,
} from "../infrastructure/db/schema/index.js";
import { runCostSql } from "./model-attempt-ledger.js";

export type BackgroundOperationKind = "memory_extraction" | "conversation_summary";

export class BackgroundJobDuplicateError extends Error {
    constructor(backgroundJobKey: string) {
        super(`Background model job already active or succeeded: ${backgroundJobKey}`);
        this.name = "BackgroundJobDuplicateError";
    }
}

export interface BackgroundAttemptScope {
    readonly db: AppDatabase;
    readonly env: BackendEnv;
    readonly workspaceId: bigint;
    readonly projectId: bigint;
    readonly backgroundJobKey: string;
    readonly operationKind: BackgroundOperationKind;
    readonly skipIfAlreadyRunningOrSucceeded?: boolean;
}

type AttemptTracker = NonNullable<ModelCompletionRequest["trackAttempt"]>;

const WINDOW_MS = 24 * 60 * 60 * 1000;

function estimateBackgroundCostSql(
    endpoint: ModelEndpointConfig,
    budget: { estimatedTokens: number; outputReserve: number },
) {
    const p = endpoint.pricingPerMillion;
    return sql`ceil(100 * (
        ${budget.estimatedTokens}::numeric * (greatest(${String(p.inputPerMillionUsd)}::numeric, ${String(p.cacheReadPerMillionUsd)}::numeric) + ${String(p.cacheWritePerMillionUsd ?? 0)}::numeric)
        + ${budget.outputReserve}::numeric * ${String(p.outputPerMillionUsd)}::numeric
    )) / 100000000`;
}

async function assertProjectCallQuotaTx(
    tx: DatabaseTransaction,
    scope: BackgroundAttemptScope,
    since: Date,
): Promise<void> {
    const [usage] = await tx
        .select({
            calls: sql<number>`(count(*) filter (where ${modelRequests.errorCode} is distinct from 'REQUEST_NOT_DISPATCHED'))::int`,
        })
        .from(modelRequests)
        .where(
            and(
                eq(modelRequests.projectId, scope.projectId),
                isNotNull(modelRequests.backgroundJobKey),
                gte(modelRequests.createdAt, since),
            ),
        );
    if ((usage?.calls ?? 0) >= scope.env.AB_BACKGROUND_LLM_PROJECT_MAX_CALLS_24H) {
        throw new AppError({
            statusCode: 422,
            code: "BUDGET_EXCEEDED",
            message: "Project 24h background LLM call quota reached.",
            details: { reason: "BACKGROUND_PROJECT_CALL_LIMIT" },
        });
    }
}

async function assertWorkspaceCostQuotaTx(
    tx: DatabaseTransaction,
    scope: BackgroundAttemptScope,
    estimated: ReturnType<typeof estimateBackgroundCostSql>,
    since: Date,
): Promise<string> {
    const cap = String(scope.env.AB_BACKGROUND_LLM_WORKSPACE_MAX_COST_24H_USD);
    const [usage] = await tx
        .select({
            reserved: sql<string>`(${estimated})::text`,
            exceeded: sql<boolean>`coalesce(${runCostSql} + ${estimated} > ${cap}::numeric, false)`,
        })
        .from(modelRequests)
        .leftJoin(usageReservations, eq(usageReservations.modelRequestId, modelRequests.id))
        .where(
            and(
                eq(modelRequests.workspaceId, scope.workspaceId),
                isNotNull(modelRequests.backgroundJobKey),
                gte(modelRequests.createdAt, since),
            ),
        );
    if (usage?.exceeded) {
        throw new AppError({
            statusCode: 422,
            code: "BUDGET_EXCEEDED",
            message: "Workspace 24h background LLM cost quota reached.",
            details: { reason: "BACKGROUND_WORKSPACE_COST_LIMIT" },
        });
    }
    return usage?.reserved ?? "0";
}

function buildBackgroundSummaryRow(
    scope: Pick<
        BackgroundAttemptScope,
        "workspaceId" | "projectId" | "backgroundJobKey" | "operationKind"
    >,
    outcome: {
        readonly failed: boolean;
        readonly now: Date;
        readonly result: ModelCompletionResult | null;
        readonly hasPendingReconciliation: boolean;
        readonly hasUnknownUsage: boolean;
        readonly countRequest: boolean;
    },
) {
    const usage = outcome.result?.usage;
    return {
        workspaceId: scope.workspaceId,
        projectId: scope.projectId,
        operationId: null,
        mediaJobId: null,
        backgroundJobKey: scope.backgroundJobKey,
        operationKind: scope.operationKind,
        operationOutcome: outcome.failed ? "failed" : "succeeded",
        requestCount: outcome.countRequest ? 1 : 0,
        failedRequestCount: outcome.countRequest && outcome.failed ? 1 : 0,
        totalInputTokens: BigInt(usage?.total_input_tokens ?? 0),
        cacheReadTokens: BigInt(usage?.cache_read_tokens ?? 0),
        cacheWriteTokens: BigInt(usage?.cache_write_tokens ?? 0),
        outputTokens: BigInt(usage?.output_tokens ?? 0),
        reasoningTokens: BigInt(usage?.reasoning_tokens ?? 0),
        totalCost: (usage?.cost_usd ?? 0).toFixed(8),
        hasUnknownUsage: outcome.hasUnknownUsage,
        hasPendingReconciliation: outcome.hasPendingReconciliation,
        finishedAt: outcome.now,
        updatedAt: outcome.now,
    };
}

export async function accumulateBackgroundSummaryTx(
    tx: DatabaseTransaction,
    scope: Parameters<typeof buildBackgroundSummaryRow>[0],
    outcome: Parameters<typeof buildBackgroundSummaryRow>[1],
): Promise<void> {
    const row = buildBackgroundSummaryRow(scope, outcome);
    const s = operationUsageSummaries;
    await tx
        .insert(s)
        .values(row)
        .onConflictDoUpdate({
            target: s.backgroundJobKey,
            set: {
                operationOutcome: row.operationOutcome,
                requestCount: sql`${s.requestCount} + ${row.requestCount}`,
                failedRequestCount: sql`${s.failedRequestCount} + ${row.failedRequestCount}`,
                totalInputTokens: sql`${s.totalInputTokens} + ${row.totalInputTokens}`,
                cacheReadTokens: sql`${s.cacheReadTokens} + ${row.cacheReadTokens}`,
                cacheWriteTokens: sql`${s.cacheWriteTokens} + ${row.cacheWriteTokens}`,
                outputTokens: sql`${s.outputTokens} + ${row.outputTokens}`,
                reasoningTokens: sql`${s.reasoningTokens} + ${row.reasoningTokens}`,
                totalCost: sql`${s.totalCost} + ${row.totalCost}::numeric`,
                hasUnknownUsage: row.hasUnknownUsage,
                hasPendingReconciliation: row.hasPendingReconciliation,
                finishedAt: outcome.now,
                updatedAt: outcome.now,
            },
        });
}

function resolveSettlementState(
    result: ModelCompletionResult | null,
    error: unknown,
    dispatched: boolean,
) {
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
    const errorCode = failed
        ? !dispatched
            ? "REQUEST_NOT_DISPATCHED"
            : (providerError?.operationErrorCode ??
              (providerError?.statusCode
                  ? `HTTP_${providerError.statusCode}`
                  : "STREAM_INTERRUPTED"))
        : null;
    return { usage, reported, rejected, pending, failed, errorCode };
}

function buildRequestSettlementPatch(
    state: ReturnType<typeof resolveSettlementState>,
    result: ModelCompletionResult | null,
    dispatched: boolean,
    startedAt: Date,
    now: Date,
) {
    const cost = state.reported && state.usage ? state.usage.cost_usd.toFixed(8) : null;
    const u = state.usage;
    return {
        cost,
        patch: {
            status: !dispatched
                ? "cancelled"
                : state.pending && !result
                  ? "timeout"
                  : state.failed
                    ? "failed"
                    : "succeeded",
            usageSource: state.reported ? "reported" : "unknown",
            errorCode: state.errorCode,
            totalInputTokens: state.reported ? BigInt(u!.total_input_tokens) : null,
            uncachedInputTokens: state.reported ? BigInt(u!.uncached_input_tokens) : null,
            cacheReadTokens: state.reported ? BigInt(u!.cache_read_tokens) : null,
            cacheWriteTokens: state.reported ? BigInt(u!.cache_write_tokens) : null,
            outputTokens: state.reported ? BigInt(u!.output_tokens) : null,
            reasoningTokens:
                state.reported && u!.reasoning_tokens !== null ? BigInt(u!.reasoning_tokens) : null,
            costAmount: cost,
            durationMs: BigInt(now.getTime() - startedAt.getTime()),
            finishedAt: now,
        },
    };
}

async function lockOpenAttemptTx(
    tx: DatabaseTransaction,
    attempt: { requestId: bigint; reservationId: bigint },
    reported: boolean,
) {
    const [current] = await tx
        .select({ status: modelRequests.status })
        .from(modelRequests)
        .where(eq(modelRequests.id, attempt.requestId))
        .for("update");
    const [reservation] = await tx
        .select({ status: usageReservations.status })
        .from(usageReservations)
        .where(eq(usageReservations.id, attempt.reservationId))
        .for("update");
    if (!current || !reservation) return null;
    const open =
        reservation.status === "reserved" ||
        (reservation.status === "pending_reconciliation" && reported);
    return open ? current : null;
}

async function recomputeBackgroundReconciliationFlagsTx(
    tx: DatabaseTransaction,
    backgroundJobKey: string,
): Promise<{ hasPendingReconciliation: boolean; hasUnknownUsage: boolean }> {
    const [pendingRes] = await tx
        .select({ id: usageReservations.id })
        .from(usageReservations)
        .where(
            and(
                eq(usageReservations.backgroundJobKey, backgroundJobKey),
                eq(usageReservations.status, "pending_reconciliation"),
            ),
        )
        .limit(1);
    const [unknownReq] = await tx
        .select({ id: modelRequests.id })
        .from(modelRequests)
        .where(
            and(
                eq(modelRequests.backgroundJobKey, backgroundJobKey),
                eq(modelRequests.usageSource, "unknown"),
                sql`${modelRequests.status} NOT IN ('cancelled', 'in_flight')`,
            ),
        )
        .limit(1);
    return {
        hasPendingReconciliation: Boolean(pendingRes),
        hasUnknownUsage: Boolean(pendingRes || unknownReq),
    };
}

async function applyBackgroundSettlementTx(
    tx: DatabaseTransaction,
    scope: BackgroundAttemptScope,
    attempt: { requestId: bigint; reservationId: bigint; startedAt: Date },
    result: ModelCompletionResult | null,
    error: unknown,
    dispatched: boolean,
): Promise<void> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(7103, hashtext(${scope.backgroundJobKey}))`);
    const state = resolveSettlementState(result, error, dispatched);
    const current = await lockOpenAttemptTx(tx, attempt, state.reported);
    if (!current) return;
    const now = new Date();
    const { cost, patch } = buildRequestSettlementPatch(
        state,
        result,
        dispatched,
        attempt.startedAt,
        now,
    );
    await tx.update(modelRequests).set(patch).where(eq(modelRequests.id, attempt.requestId));
    const resStatus = state.reported
        ? "settled"
        : state.rejected
          ? "released"
          : "pending_reconciliation";
    await tx
        .update(usageReservations)
        .set({ status: resStatus, settledCost: cost, updatedAt: now })
        .where(eq(usageReservations.id, attempt.reservationId));
    const flags = await recomputeBackgroundReconciliationFlagsTx(tx, scope.backgroundJobKey);
    await accumulateBackgroundSummaryTx(tx, scope, {
        failed: state.failed,
        now,
        result: state.reported ? result : null,
        hasPendingReconciliation: flags.hasPendingReconciliation,
        hasUnknownUsage: flags.hasUnknownUsage,
        countRequest: dispatched && current.status === "in_flight",
    });
}

async function assertNotDuplicateBackgroundJobTx(
    tx: DatabaseTransaction,
    scope: BackgroundAttemptScope,
    now: Date,
): Promise<void> {
    if (!scope.skipIfAlreadyRunningOrSucceeded) return;
    const [done] = await tx
        .select({ outcome: operationUsageSummaries.operationOutcome })
        .from(operationUsageSummaries)
        .where(eq(operationUsageSummaries.backgroundJobKey, scope.backgroundJobKey))
        .limit(1);
    if (done?.outcome === "succeeded") {
        throw new BackgroundJobDuplicateError(scope.backgroundJobKey);
    }
    const [active] = await tx
        .select({ id: usageReservations.id })
        .from(usageReservations)
        .where(
            and(
                eq(usageReservations.backgroundJobKey, scope.backgroundJobKey),
                eq(usageReservations.status, "reserved"),
                gt(usageReservations.expiresAt, now),
            ),
        )
        .limit(1);
    if (active) {
        throw new BackgroundJobDuplicateError(scope.backgroundJobKey);
    }
}

async function insertBackgroundAttemptTx(
    tx: DatabaseTransaction,
    scope: BackgroundAttemptScope,
    endpoint: ModelEndpointConfig,
    budget: { estimatedTokens: number; outputReserve: number },
    startedAt: Date,
): Promise<{ requestId: bigint; reservationId: bigint }> {
    const since = new Date(startedAt.getTime() - WINDOW_MS);
    const estimated = estimateBackgroundCostSql(endpoint, budget);
    await tx.execute(
        sql`SELECT pg_advisory_xact_lock(7102, (${scope.workspaceId} % 2147483647)::int)`,
    );
    await assertNotDuplicateBackgroundJobTx(tx, scope, startedAt);
    await assertProjectCallQuotaTx(tx, scope, since);
    const reserved = await assertWorkspaceCostQuotaTx(tx, scope, estimated, since);
    const [request] = await tx
        .insert(modelRequests)
        .values({
            publicId: nanoid(21),
            workspaceId: scope.workspaceId,
            projectId: scope.projectId,
            backgroundJobKey: scope.backgroundJobKey,
            purpose: "summarization",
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
            projectId: scope.projectId,
            backgroundJobKey: scope.backgroundJobKey,
            modelRequestId: request!.id,
            reservedCost: reserved,
            reservedTokens: BigInt(budget.estimatedTokens + budget.outputReserve),
            expiresAt: new Date(startedAt.getTime() + 180_000),
        })
        .returning({ id: usageReservations.id });
    return { requestId: request!.id, reservationId: reservation!.id };
}

export function trackBackgroundModelAttempt(scope: BackgroundAttemptScope): AttemptTracker {
    return async (endpoint, budget) => {
        const startedAt = new Date();
        const attempt = await scope.db.transaction((tx) =>
            insertBackgroundAttemptTx(tx, scope, endpoint, budget, startedAt),
        );
        return async (result, error, dispatched = true) => {
            await scope.db.transaction((tx) =>
                applyBackgroundSettlementTx(
                    tx,
                    scope,
                    { ...attempt, startedAt },
                    result,
                    error,
                    dispatched,
                ),
            );
        };
    };
}

export { recoverExpiredBackgroundModelRequests } from "./background-model-recovery.js";
