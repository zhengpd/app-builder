import { and, eq, inArray, lte } from "drizzle-orm";
import type { Logger } from "pino";
import type { MediaJobStatus, VideoAspectRatio, VideoResolution } from "@app-builder/contracts";
import type { VideoEndpointConfig } from "../agents/video-gateway.js";
import { insertGeneratedVideoAssetTx } from "../domains/assets/asset-service.js";
import {
    buildVideoCardMetadata,
    emitMediaJobUpdatedTx,
    enqueueVideoJobWorkTx,
    isTerminalMediaJobStatus,
} from "../domains/media/video-job-service.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    assets,
    conversations,
    mediaGenerationJobs,
    messages,
    projects,
} from "../infrastructure/db/schema/index.js";
import type { DatabaseTransaction } from "../infrastructure/db/tx.js";
import type { ObjectStore, StreamPutResult } from "../infrastructure/storage/local-object-store.js";
import { settleVideoJobLedgerTx } from "./video-attempt-ledger.js";

export interface LoadedJobContext {
    readonly job: typeof mediaGenerationJobs.$inferSelect;
    readonly projectPublicId: string;
    readonly conversationPublicId: string;
    readonly messagePublicId: string;
    readonly posterPublicId: string | null;
    readonly parentPublicId: string | null;
}

const STUCK_PHASE_MS = 5 * 60_000;

export async function loadJobContextTx(
    tx: DatabaseTransaction,
    jobPublicId: string,
): Promise<LoadedJobContext | null> {
    const [job] = await tx
        .select()
        .from(mediaGenerationJobs)
        .where(eq(mediaGenerationJobs.publicId, jobPublicId))
        .for("update");
    if (!job) return null;
    const [[project], [conv], [msg]] = await Promise.all([
        tx
            .select({ publicId: projects.publicId })
            .from(projects)
            .where(eq(projects.id, job.projectId))
            .limit(1),
        tx
            .select({ publicId: conversations.publicId })
            .from(conversations)
            .where(eq(conversations.id, job.conversationId))
            .limit(1),
        tx
            .select({ publicId: messages.publicId })
            .from(messages)
            .where(eq(messages.id, job.messageId))
            .limit(1),
    ]);
    const [poster] = job.posterAssetId
        ? await tx
              .select({ publicId: assets.publicId })
              .from(assets)
              .where(eq(assets.id, job.posterAssetId))
              .limit(1)
        : [undefined];
    const [parent] = job.parentJobId
        ? await tx
              .select({ publicId: mediaGenerationJobs.publicId })
              .from(mediaGenerationJobs)
              .where(eq(mediaGenerationJobs.id, job.parentJobId))
              .limit(1)
        : [undefined];
    return {
        job,
        projectPublicId: project?.publicId ?? "",
        conversationPublicId: conv?.publicId ?? "",
        messagePublicId: msg?.publicId ?? "",
        posterPublicId: poster?.publicId ?? null,
        parentPublicId: parent?.publicId ?? null,
    };
}

export function buildMetadataForState(
    ctx: LoadedJobContext,
    overrides: {
        status: MediaJobStatus;
        assetId?: string | null;
        sizeBytes?: number | null;
        softSizeWarning?: boolean;
        errorCode?: string | null;
        errorMessage?: string | null;
    },
) {
    return buildVideoCardMetadata({
        jobPublicId: ctx.job.publicId,
        logicalKey: ctx.job.logicalKey,
        revision: ctx.job.revision,
        status: overrides.status,
        prompt: ctx.job.prompt,
        durationSec: ctx.job.durationSec,
        resolution: ctx.job.resolution as VideoResolution,
        aspectRatio: ctx.job.aspectRatio as VideoAspectRatio,
        generateAudio: ctx.job.generateAudio,
        assetId: overrides.assetId ?? null,
        posterAssetId: ctx.posterPublicId,
        sizeBytes: overrides.sizeBytes ?? null,
        softSizeWarning: overrides.softSizeWarning ?? false,
        errorCode: overrides.errorCode ?? null,
        errorMessage: overrides.errorMessage ?? null,
        parentVideoJobId: ctx.parentPublicId,
    });
}

export async function loadFirstFrameDataUrl(
    db: AppDatabase,
    objectStore: ObjectStore,
    assetId: bigint | null,
): Promise<string | undefined> {
    if (!assetId) return undefined;
    const [row] = await db
        .select({ storageKey: assets.storageKey, mimeType: assets.mimeType })
        .from(assets)
        .where(eq(assets.id, assetId))
        .limit(1);
    if (!row) return undefined;
    const bytes = await objectStore.get(row.storageKey);
    return `data:${row.mimeType};base64,${bytes.toString("base64")}`;
}

export async function failVideoJob(
    db: AppDatabase,
    jobPublicId: string,
    errorCode: string,
    errorMessage: string,
    ledgerOutcome: "released" | "pending_reconciliation",
    expectedStatus?: MediaJobStatus,
): Promise<boolean> {
    const now = new Date();
    const safeMsg = errorMessage.slice(0, 500);
    return db.transaction(async (tx) => {
        const ctx = await loadJobContextTx(tx, jobPublicId);
        if (!ctx || isTerminalMediaJobStatus(ctx.job.status)) return false;
        if (expectedStatus && ctx.job.status !== expectedStatus) return false;
        await tx
            .update(mediaGenerationJobs)
            .set({
                status: "failed",
                errorCode,
                errorMessage: safeMsg,
                nextPollAt: null,
                finishedAt: now,
                updatedAt: now,
            })
            .where(eq(mediaGenerationJobs.id, ctx.job.id));
        const scope = {
            workspaceId: ctx.job.workspaceId,
            projectId: ctx.job.projectId,
            mediaJobId: ctx.job.id,
        };
        await settleVideoJobLedgerTx(tx, scope, { outcome: ledgerOutcome, errorCode }, now);
        const metadata = buildMetadataForState(ctx, {
            status: "failed",
            errorCode,
            errorMessage: safeMsg,
        });
        await emitMediaJobUpdatedTx(tx, {
            projectPublicId: ctx.projectPublicId,
            conversationPublicId: ctx.conversationPublicId,
            messageId: ctx.job.messageId,
            messagePublicId: ctx.messagePublicId,
            jobId: ctx.job.id,
            jobPublicId: ctx.job.publicId,
            metadata,
            now,
        });
        return true;
    });
}

async function persistReadyStateTx(
    tx: DatabaseTransaction,
    locked: LoadedJobContext,
    asset: { id: bigint; publicId: string; mimeType: string },
    stored: StreamPutResult,
    softSizeWarning: boolean,
    now: Date,
) {
    await tx
        .update(mediaGenerationJobs)
        .set({
            status: "ready",
            resultAssetId: asset.id,
            metadataJson: {
                sizeBytes: stored.sizeBytes,
                softSizeWarning,
                mimeType: asset.mimeType,
            },
            nextPollAt: null,
            finishedAt: now,
            updatedAt: now,
        })
        .where(eq(mediaGenerationJobs.id, locked.job.id));
    await emitMediaJobUpdatedTx(tx, {
        projectPublicId: locked.projectPublicId,
        conversationPublicId: locked.conversationPublicId,
        messageId: locked.job.messageId,
        messagePublicId: locked.messagePublicId,
        jobId: locked.job.id,
        jobPublicId: locked.job.publicId,
        metadata: buildMetadataForState(locked, {
            status: "ready",
            assetId: asset.publicId,
            sizeBytes: stored.sizeBytes,
            softSizeWarning,
        }),
        now,
    });
}

export async function commitCompletedVideoTx(
    tx: DatabaseTransaction,
    jobPublicId: string,
    stored: StreamPutResult,
    endpoint: VideoEndpointConfig,
    rawUsage?: Record<string, unknown>,
): Promise<void> {
    const locked = await loadJobContextTx(tx, jobPublicId);
    if (!locked || locked.job.status !== "downloading") throw new Error("JOB_NOT_DOWNLOADING");
    const now = new Date();
    const softSizeWarning = stored.sizeBytes > endpoint.softWarnBytes;
    const shortId = locked.job.publicId.slice(0, 8);
    const asset = await insertGeneratedVideoAssetTx(tx, {
        workspaceId: locked.job.workspaceId,
        projectId: locked.job.projectId,
        createdByUserId: locked.job.createdByUserId,
        originalFilename: `video-${shortId}-v${locked.job.revision}.mp4`,
        storageKey: stored.storageKey,
        sizeBytes: stored.sizeBytes,
        sha256: stored.sha256,
        headerBytes: stored.headerBytes,
    });
    await settleVideoJobLedgerTx(
        tx,
        {
            workspaceId: locked.job.workspaceId,
            projectId: locked.job.projectId,
            mediaJobId: locked.job.id,
        },
        { outcome: "succeeded", costUsd: endpoint.pricePerJobUsd, rawUsage },
        now,
    );
    await persistReadyStateTx(tx, locked, asset, stored, softSizeWarning, now);
}

async function recoverStuckInFlightPhases(db: AppDatabase, logger: Logger): Promise<number> {
    const stuckCutoff = new Date(Date.now() - STUCK_PHASE_MS);
    const stuck = await db
        .select({ publicId: mediaGenerationJobs.publicId, status: mediaGenerationJobs.status })
        .from(mediaGenerationJobs)
        .where(
            and(
                inArray(mediaGenerationJobs.status, ["submitting", "downloading"]),
                lte(mediaGenerationJobs.updatedAt, stuckCutoff),
            ),
        )
        .limit(20);
    let recovered = 0;
    for (const row of stuck) {
        if (row.status === "submitting") {
            const failed = await failVideoJob(
                db,
                row.publicId,
                "VIDEO_GENERATION_FAILED",
                "Video submission did not complete before worker recovery timeout.",
                "pending_reconciliation",
                "submitting",
            );
            if (failed) recovered += 1;
        } else {
            await db.transaction(async (tx) => {
                const ctx = await loadJobContextTx(tx, row.publicId);
                if (!ctx || ctx.job.status !== "downloading" || !ctx.job.providerTaskId) return;
                const now = new Date();
                await tx
                    .update(mediaGenerationJobs)
                    .set({ status: "generating", nextPollAt: now, updatedAt: now })
                    .where(eq(mediaGenerationJobs.id, ctx.job.id));
                await enqueueVideoJobWorkTx(tx, {
                    projectPublicId: ctx.projectPublicId,
                    jobId: ctx.job.id,
                    jobPublicId: ctx.job.publicId,
                });
                recovered += 1;
            });
        }
    }
    if (recovered > 0)
        logger.warn({ recovered_stuck_video_jobs: recovered }, "recovered_stuck_video_jobs");
    return recovered;
}

export async function recoverDueVideoJobs(db: AppDatabase, logger: Logger): Promise<number> {
    let recovered = await recoverStuckInFlightPhases(db, logger);
    const staleBefore = new Date(Date.now() - 20_000);
    const due = await db
        .select({ publicId: mediaGenerationJobs.publicId })
        .from(mediaGenerationJobs)
        .where(
            and(
                inArray(mediaGenerationJobs.status, ["queued", "generating", "cancelling"]),
                lte(mediaGenerationJobs.nextPollAt, staleBefore),
            ),
        )
        .limit(20);
    for (const item of due) {
        await db.transaction(async (tx) => {
            const ctx = await loadJobContextTx(tx, item.publicId);
            if (!ctx || !["queued", "generating", "cancelling"].includes(ctx.job.status)) return;
            await tx
                .update(mediaGenerationJobs)
                .set({ nextPollAt: new Date(Date.now() + 30_000), updatedAt: new Date() })
                .where(eq(mediaGenerationJobs.id, ctx.job.id));
            await enqueueVideoJobWorkTx(tx, {
                projectPublicId: ctx.projectPublicId,
                jobId: ctx.job.id,
                jobPublicId: ctx.job.publicId,
            });
            recovered += 1;
        });
    }
    if (recovered > 0) logger.info({ recovered_video_jobs: recovered }, "recovered_due_video_jobs");
    return recovered;
}
