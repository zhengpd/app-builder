import { and, desc, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { VideoEndpointConfig } from "../agents/video-gateway.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    modelRequests,
    operationUsageSummaries,
    usageReservations,
} from "../infrastructure/db/schema/index.js";
import type { DatabaseTransaction } from "../infrastructure/db/tx.js";

export interface VideoLedgerScope {
    readonly workspaceId: bigint;
    readonly projectId: bigint;
    readonly mediaJobId: bigint;
}

export interface VideoLedgerReservation {
    readonly requestId: bigint;
    readonly reservationId: bigint;
    readonly startedAt: Date;
}

export interface VideoLedgerSettlementInput {
    readonly outcome: "succeeded" | "released" | "pending_reconciliation";
    readonly costUsd?: number;
    readonly errorCode?: string | null;
    readonly providerRequestId?: string;
    readonly rawUsage?: Record<string, unknown>;
}

export async function reserveVideoJobBudgetTx(
    tx: DatabaseTransaction,
    scope: VideoLedgerScope,
    endpoint: VideoEndpointConfig,
    now = new Date(),
): Promise<VideoLedgerReservation> {
    const reserved = Math.max(0, endpoint.pricePerJobUsd).toFixed(8);
    const [request] = await tx
        .insert(modelRequests)
        .values({
            publicId: nanoid(21),
            workspaceId: scope.workspaceId,
            projectId: scope.projectId,
            operationId: null,
            mediaJobId: scope.mediaJobId,
            purpose: "video_generation",
            provider: endpoint.provider,
            endpointId: endpoint.id,
            modelName: endpoint.modelName,
            pricingSnapshot: { currency: "USD", pricePerJobUsd: endpoint.pricePerJobUsd },
            startedAt: now,
        })
        .returning({ id: modelRequests.id });

    const [reservation] = await tx
        .insert(usageReservations)
        .values({
            projectId: scope.projectId,
            operationId: null,
            mediaJobId: scope.mediaJobId,
            modelRequestId: request!.id,
            reservedCost: reserved,
            reservedTokens: 0n,
            expiresAt: new Date(now.getTime() + endpoint.maxWaitMs + 60_000),
        })
        .returning({ id: usageReservations.id });

    return { requestId: request!.id, reservationId: reservation!.id, startedAt: now };
}

export async function recordVideoProviderRequestIdTx(
    tx: DatabaseTransaction,
    mediaJobId: bigint,
    providerRequestId?: string,
): Promise<void> {
    if (!providerRequestId) return;
    const [request] = await tx
        .select({ id: modelRequests.id })
        .from(modelRequests)
        .where(eq(modelRequests.mediaJobId, mediaJobId))
        .orderBy(desc(modelRequests.id))
        .limit(1);
    if (!request) return;
    await tx
        .update(modelRequests)
        .set({ providerRequestId })
        .where(eq(modelRequests.id, request.id));
}

async function upsertVideoSummaryTx(
    tx: DatabaseTransaction,
    scope: VideoLedgerScope,
    params: {
        costStr: string;
        reqDelta: number;
        failDelta: number;
        pending: boolean;
        outcomeLabel: string;
        now: Date;
    },
): Promise<void> {
    const summary = operationUsageSummaries;
    await tx
        .insert(summary)
        .values({
            workspaceId: scope.workspaceId,
            projectId: scope.projectId,
            operationId: null,
            mediaJobId: scope.mediaJobId,
            operationKind: "video_generation",
            operationOutcome: params.outcomeLabel,
            requestCount: Math.max(0, params.reqDelta),
            failedRequestCount: Math.max(0, params.failDelta),
            totalCost: params.costStr,
            hasUnknownUsage: params.pending,
            hasPendingReconciliation: params.pending,
            finishedAt: params.now,
            updatedAt: params.now,
        })
        .onConflictDoUpdate({
            target: summary.mediaJobId,
            set: {
                operationOutcome: params.outcomeLabel,
                requestCount: sql`${summary.requestCount} + ${params.reqDelta}`,
                failedRequestCount: sql`GREATEST(0, ${summary.failedRequestCount} + ${params.failDelta})`,
                totalCost: sql`${summary.totalCost} + ${params.costStr}::numeric`,
                hasUnknownUsage: params.pending,
                hasPendingReconciliation: params.pending,
                finishedAt: params.now,
                updatedAt: params.now,
            },
        });
}

function resolveRequestStatus(input: VideoLedgerSettlementInput): string {
    if (input.outcome === "succeeded") return "succeeded";
    if (input.outcome === "released") return "cancelled";
    if (input.errorCode === "CANCELLED_BY_USER") return "cancelled";
    if (input.errorCode === "VIDEO_RESULT_SAFETY_LIMIT_EXCEEDED") return "failed";
    return "timeout";
}

async function loadLockedLedgerRowsTx(tx: DatabaseTransaction, mediaJobId: bigint) {
    const [request] = await tx
        .select()
        .from(modelRequests)
        .where(eq(modelRequests.mediaJobId, mediaJobId))
        .orderBy(desc(modelRequests.id))
        .limit(1)
        .for("update");
    if (!request) return null;
    const [reservation] = await tx
        .select()
        .from(usageReservations)
        .where(eq(usageReservations.modelRequestId, request.id))
        .limit(1)
        .for("update");
    return { request, reservation };
}

function resolveSettlementErrorCode(input: VideoLedgerSettlementInput): string | null {
    if (input.outcome === "succeeded") return null;
    if (input.outcome === "released") return "REQUEST_NOT_DISPATCHED";
    return input.errorCode ?? "VIDEO_GENERATION_FAILED";
}

function canSettleReservationStatus(
    status: string | undefined,
    outcome: VideoLedgerSettlementInput["outcome"],
): { allowed: boolean; reconcilingSuccess: boolean; lateDispatchedAfterRelease: boolean } {
    const reconcilingSuccess = status === "pending_reconciliation" && outcome === "succeeded";
    const lateDispatchedAfterRelease =
        status === "released" && outcome === "pending_reconciliation";
    const allowed =
        !status || status === "reserved" || reconcilingSuccess || lateDispatchedAfterRelease;
    return { allowed, reconcilingSuccess, lateDispatchedAfterRelease };
}

export async function settleVideoJobLedgerTx(
    tx: DatabaseTransaction,
    scope: VideoLedgerScope,
    input: VideoLedgerSettlementInput,
    now = new Date(),
): Promise<void> {
    const locked = await loadLockedLedgerRowsTx(tx, scope.mediaJobId);
    if (!locked) return;
    const { request, reservation } = locked;
    const state = canSettleReservationStatus(reservation?.status, input.outcome);
    if (!state.allowed) return;

    const isSuccess = input.outcome === "succeeded";
    const isReleased = input.outcome === "released";
    const costStr = isSuccess ? Math.max(0, input.costUsd ?? 0).toFixed(8) : "0.00000000";
    const resStatus = isSuccess ? "settled" : isReleased ? "released" : "pending_reconciliation";
    await tx
        .update(modelRequests)
        .set({
            status: resolveRequestStatus(input),
            usageSource: isSuccess ? "reported" : "unknown",
            errorCode: resolveSettlementErrorCode(input),
            providerRequestId: input.providerRequestId ?? request.providerRequestId,
            providerUsageRaw: input.rawUsage ?? request.providerUsageRaw,
            costAmount: isSuccess ? costStr : null,
            durationMs: BigInt(Math.max(0, now.getTime() - request.startedAt.getTime())),
            finishedAt: now,
        })
        .where(eq(modelRequests.id, request.id));
    if (reservation) {
        await tx
            .update(usageReservations)
            .set({ status: resStatus, settledCost: isSuccess ? costStr : null, updatedAt: now })
            .where(eq(usageReservations.id, reservation.id));
    }
    const reqDelta =
        state.lateDispatchedAfterRelease || (!isReleased && request.status === "in_flight") ? 1 : 0;
    const failDelta = state.reconcilingSuccess ? -1 : reqDelta === 1 && !isSuccess ? 1 : 0;
    await upsertVideoSummaryTx(tx, scope, {
        costStr,
        reqDelta,
        failDelta,
        pending: input.outcome === "pending_reconciliation",
        outcomeLabel: isSuccess ? "succeeded" : isReleased ? "cancelled" : "failed",
        now,
    });
}

export async function settleVideoJobLedger(
    db: AppDatabase,
    scope: VideoLedgerScope,
    input: VideoLedgerSettlementInput,
): Promise<void> {
    await db.transaction((tx) => settleVideoJobLedgerTx(tx, scope, input));
}

export async function hasInFlightVideoRequestTx(
    tx: DatabaseTransaction,
    mediaJobId: bigint,
): Promise<boolean> {
    const [row] = await tx
        .select({ id: modelRequests.id })
        .from(modelRequests)
        .where(and(eq(modelRequests.mediaJobId, mediaJobId), eq(modelRequests.status, "in_flight")))
        .limit(1);
    return Boolean(row);
}

export async function hasDispatchedVideoRequest(
    tx: DatabaseTransaction,
    mediaJobId: bigint,
): Promise<boolean> {
    const [row] = await tx
        .select({ id: modelRequests.id })
        .from(modelRequests)
        .where(
            and(
                eq(modelRequests.mediaJobId, mediaJobId),
                sql`${modelRequests.errorCode} is distinct from 'REQUEST_NOT_DISPATCHED'`,
            ),
        )
        .limit(1);
    return Boolean(row);
}
