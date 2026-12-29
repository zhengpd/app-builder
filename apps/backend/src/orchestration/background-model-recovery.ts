import { and, eq, isNotNull, lt, sql } from "drizzle-orm";
import type { AppDatabase } from "../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../infrastructure/db/tx.js";
import { modelRequests, usageReservations } from "../infrastructure/db/schema/index.js";
import {
    accumulateBackgroundSummaryTx,
    type BackgroundOperationKind,
} from "./background-model-ledger.js";

interface ExpiredBgReservation {
    readonly reservationId: bigint;
    readonly requestId: bigint;
    readonly backgroundJobKey: string;
    readonly projectId: bigint;
}

async function markExpiredReservationAndSummaryTx(
    tx: DatabaseTransaction,
    item: ExpiredBgReservation,
    workspaceId: bigint,
    countRequest: boolean,
    now: Date,
): Promise<void> {
    if (countRequest) {
        await tx
            .update(modelRequests)
            .set({
                status: "timeout",
                usageSource: "unknown",
                errorCode: "BACKGROUND_EXECUTION_INTERRUPTED",
                finishedAt: now,
            })
            .where(eq(modelRequests.id, item.requestId));
    }
    await tx
        .update(usageReservations)
        .set({ status: "pending_reconciliation", updatedAt: now })
        .where(eq(usageReservations.id, item.reservationId));
    const operationKind: BackgroundOperationKind = item.backgroundJobKey.startsWith("conv_sum:")
        ? "conversation_summary"
        : "memory_extraction";
    await accumulateBackgroundSummaryTx(
        tx,
        {
            workspaceId,
            projectId: item.projectId,
            backgroundJobKey: item.backgroundJobKey,
            operationKind,
        },
        {
            failed: true,
            now,
            result: null,
            hasPendingReconciliation: true,
            hasUnknownUsage: true,
            countRequest,
        },
    );
}

async function sweepSingleExpiredBackgroundReservation(
    db: AppDatabase,
    item: ExpiredBgReservation,
    now: Date,
): Promise<boolean> {
    return db.transaction(async (tx) => {
        await tx.execute(
            sql`SELECT pg_advisory_xact_lock(7103, hashtext(${item.backgroundJobKey}))`,
        );
        const [req] = await tx
            .select({ workspaceId: modelRequests.workspaceId, status: modelRequests.status })
            .from(modelRequests)
            .where(eq(modelRequests.id, item.requestId))
            .for("update");
        const [res] = await tx
            .select({ status: usageReservations.status })
            .from(usageReservations)
            .where(eq(usageReservations.id, item.reservationId))
            .for("update");
        if (!req || !res || res.status !== "reserved") return false;
        await markExpiredReservationAndSummaryTx(
            tx,
            item,
            req.workspaceId,
            req.status === "in_flight",
            now,
        );
        return true;
    });
}

export async function recoverExpiredBackgroundModelRequests(
    db: AppDatabase,
    now = new Date(),
): Promise<number> {
    const expired = await db
        .select({
            reservationId: usageReservations.id,
            requestId: usageReservations.modelRequestId,
            backgroundJobKey: usageReservations.backgroundJobKey,
            projectId: usageReservations.projectId,
        })
        .from(usageReservations)
        .where(
            and(
                isNotNull(usageReservations.backgroundJobKey),
                eq(usageReservations.status, "reserved"),
                lt(usageReservations.expiresAt, now),
            ),
        )
        .limit(50);
    let recovered = 0;
    for (const item of expired) {
        if (!item.backgroundJobKey || !item.requestId) continue;
        if (
            await sweepSingleExpiredBackgroundReservation(
                db,
                { ...item, backgroundJobKey: item.backgroundJobKey, requestId: item.requestId },
                now,
            )
        ) {
            recovered += 1;
        }
    }
    return recovered;
}
