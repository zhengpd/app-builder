import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import type { MediaJobStatus, VideoAspectRatio, VideoResolution } from "@app-builder/contracts";
import { ProviderRequestError } from "../agents/model-gateway.js";
import {
    createDefaultVideoGateway,
    type VideoEndpointConfig,
    type VideoGateway,
    type VideoSubmitResult,
} from "../agents/video-gateway.js";
import type { BackendEnv } from "../config/env.js";
import {
    emitMediaJobUpdatedTx,
    enqueueVideoJobWorkTx,
    isTerminalMediaJobStatus,
} from "../domains/media/video-job-service.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import { mediaGenerationJobs } from "../infrastructure/db/schema/index.js";
import {
    createLocalObjectStore,
    type ObjectStore,
} from "../infrastructure/storage/local-object-store.js";
import {
    hasDispatchedVideoRequest,
    hasInFlightVideoRequestTx,
    recordVideoProviderRequestIdTx,
    reserveVideoJobBudgetTx,
    settleVideoJobLedgerTx,
} from "./video-attempt-ledger.js";
import {
    buildMetadataForState,
    commitCompletedVideoTx,
    failVideoJob,
    loadFirstFrameDataUrl,
    loadJobContextTx,
    recoverDueVideoJobs,
    type LoadedJobContext,
} from "./video-job-runner-helpers.js";

export { recoverDueVideoJobs };

export interface VideoJobRunnerDeps {
    readonly env: BackendEnv;
    readonly db: AppDatabase;
    readonly logger: Logger;
    readonly objectStore?: ObjectStore;
    readonly videoGateway?: VideoGateway;
}

export interface VideoJobPayload {
    readonly projectPublicId: string;
    readonly jobPublicId: string;
}

async function claimQueuedForSubmit(
    db: AppDatabase,
    jobPublicId: string,
    endpoint: VideoEndpointConfig,
): Promise<LoadedJobContext | null> {
    return db.transaction(async (tx) => {
        const ctx = await loadJobContextTx(tx, jobPublicId);
        if (!ctx || ctx.job.status !== "queued") return null;
        if (ctx.job.providerTaskId || (await hasDispatchedVideoRequest(tx, ctx.job.id)))
            return null;
        const now = new Date();
        await tx
            .update(mediaGenerationJobs)
            .set({ status: "submitting", nextPollAt: null, updatedAt: now })
            .where(eq(mediaGenerationJobs.id, ctx.job.id));
        await reserveVideoJobBudgetTx(
            tx,
            {
                workspaceId: ctx.job.workspaceId,
                projectId: ctx.job.projectId,
                mediaJobId: ctx.job.id,
            },
            endpoint,
            now,
        );
        return ctx;
    });
}

async function recordLateCancelledSubmitTx(
    tx: Parameters<Parameters<AppDatabase["transaction"]>[0]>[0],
    ctx: LoadedJobContext,
    providerTaskId: string,
    now: Date,
): Promise<void> {
    await tx
        .update(mediaGenerationJobs)
        .set({ providerTaskId, submittedAt: now, updatedAt: now })
        .where(eq(mediaGenerationJobs.id, ctx.job.id));
    await settleVideoJobLedgerTx(
        tx,
        {
            workspaceId: ctx.job.workspaceId,
            projectId: ctx.job.projectId,
            mediaJobId: ctx.job.id,
        },
        { outcome: "pending_reconciliation", errorCode: "CANCELLED_BY_USER" },
        now,
    );
}

async function recordActiveSubmitTx(
    tx: Parameters<Parameters<AppDatabase["transaction"]>[0]>[0],
    ctx: LoadedJobContext,
    submitted: VideoSubmitResult,
    pollIntervalMs: number,
    now: Date,
): Promise<void> {
    const cancelling = ctx.job.status === "cancelling";
    const nextStatus: MediaJobStatus = cancelling ? "cancelling" : "generating";
    await tx
        .update(mediaGenerationJobs)
        .set({
            status: nextStatus,
            providerTaskId: submitted.providerTaskId,
            submittedAt: now,
            nextPollAt: cancelling ? now : new Date(now.getTime() + pollIntervalMs),
            updatedAt: now,
        })
        .where(eq(mediaGenerationJobs.id, ctx.job.id));
    await enqueueVideoJobWorkTx(tx, {
        projectPublicId: ctx.projectPublicId,
        jobId: ctx.job.id,
        jobPublicId: ctx.job.publicId,
        delayMs: cancelling ? 0 : pollIntervalMs,
    });
    await emitMediaJobUpdatedTx(tx, {
        projectPublicId: ctx.projectPublicId,
        conversationPublicId: ctx.conversationPublicId,
        messageId: ctx.job.messageId,
        messagePublicId: ctx.messagePublicId,
        jobId: ctx.job.id,
        jobPublicId: ctx.job.publicId,
        metadata: buildMetadataForState(ctx, { status: nextStatus }),
        now,
    });
}

async function recordSubmitSuccess(
    deps: VideoJobRunnerDeps,
    gateway: VideoGateway,
    endpoint: VideoEndpointConfig,
    jobPublicId: string,
    submitted: VideoSubmitResult,
): Promise<void> {
    const now = new Date();
    const alreadyCancelled = await deps.db.transaction(async (tx) => {
        const ctx = await loadJobContextTx(tx, jobPublicId);
        if (!ctx) return false;
        await recordVideoProviderRequestIdTx(tx, ctx.job.id, submitted.providerRequestId);
        if (isTerminalMediaJobStatus(ctx.job.status)) {
            await recordLateCancelledSubmitTx(tx, ctx, submitted.providerTaskId, now);
            return true;
        }
        await recordActiveSubmitTx(tx, ctx, submitted, endpoint.pollIntervalMs, now);
        return false;
    });
    if (alreadyCancelled && gateway.isConfigured()) {
        await gateway.cancelTask(submitted.providerTaskId).catch((err) => {
            deps.logger.warn({ err, job_id: jobPublicId }, "late_video_remote_cancel_failed");
        });
    }
}

async function handleSubmitFailure(
    db: AppDatabase,
    jobPublicId: string,
    error: unknown,
    submitReturned: boolean,
): Promise<void> {
    const providerErr = error instanceof ProviderRequestError ? error : null;
    const dispatched =
        submitReturned || (providerErr ? providerErr.requestDispatched !== false : false);
    const code = providerErr?.operationErrorCode ?? "VIDEO_GENERATION_FAILED";
    const msg = error instanceof Error ? error.message : "Video generation submit failed.";
    await failVideoJob(
        db,
        jobPublicId,
        code,
        msg,
        dispatched ? "pending_reconciliation" : "released",
    );
}

async function handleSubmitPhase(
    deps: VideoJobRunnerDeps,
    gateway: VideoGateway,
    objectStore: ObjectStore,
    jobPublicId: string,
): Promise<void> {
    const endpoint = gateway.getEndpoint();
    if (!endpoint) {
        await failVideoJob(
            deps.db,
            jobPublicId,
            "VIDEO_GENERATION_UNCONFIGURED",
            "Video generation provider is not configured.",
            "released",
        );
        return;
    }
    const prepared = await claimQueuedForSubmit(deps.db, jobPublicId, endpoint);
    if (!prepared) return;

    let submitReturned = false;
    try {
        const firstFrameImageDataUrl = await loadFirstFrameDataUrl(
            deps.db,
            objectStore,
            prepared.job.firstFrameAssetId,
        );
        const submitted = await gateway.submitTask({
            prompt: prepared.job.prompt,
            durationSec: prepared.job.durationSec,
            resolution: prepared.job.resolution as VideoResolution,
            aspectRatio: prepared.job.aspectRatio as VideoAspectRatio,
            outputFormat: "mp4",
            generateAudio: prepared.job.generateAudio,
            firstFrameImageDataUrl,
        });
        submitReturned = true;
        await recordSubmitSuccess(deps, gateway, endpoint, jobPublicId, submitted);
    } catch (error) {
        await handleSubmitFailure(deps.db, jobPublicId, error, submitReturned);
    }
}

async function finalizeCancelledJobTx(
    tx: Parameters<Parameters<AppDatabase["transaction"]>[0]>[0],
    jobPublicId: string,
    now: Date,
): Promise<void> {
    const locked = await loadJobContextTx(tx, jobPublicId);
    if (!locked || locked.job.status !== "cancelling") return;
    await tx
        .update(mediaGenerationJobs)
        .set({ status: "cancelled", nextPollAt: null, finishedAt: now, updatedAt: now })
        .where(eq(mediaGenerationJobs.id, locked.job.id));
    await settleVideoJobLedgerTx(
        tx,
        {
            workspaceId: locked.job.workspaceId,
            projectId: locked.job.projectId,
            mediaJobId: locked.job.id,
        },
        {
            outcome: locked.job.providerTaskId ? "pending_reconciliation" : "released",
            errorCode: "CANCELLED_BY_USER",
        },
        now,
    );
    await emitMediaJobUpdatedTx(tx, {
        projectPublicId: locked.projectPublicId,
        conversationPublicId: locked.conversationPublicId,
        messageId: locked.job.messageId,
        messagePublicId: locked.messagePublicId,
        jobId: locked.job.id,
        jobPublicId: locked.job.publicId,
        metadata: buildMetadataForState(locked, { status: "cancelled" }),
        now,
    });
}

async function handleCancelPhase(
    deps: VideoJobRunnerDeps,
    gateway: VideoGateway,
    jobPublicId: string,
): Promise<void> {
    const check = await deps.db.transaction(async (tx) => {
        const ctx = await loadJobContextTx(tx, jobPublicId);
        if (!ctx || ctx.job.status !== "cancelling") return { action: "skip" as const };
        const submitActive =
            !ctx.job.providerTaskId &&
            (await hasInFlightVideoRequestTx(tx, ctx.job.id)) &&
            Date.now() - ctx.job.updatedAt.getTime() < 45_000;
        if (submitActive) {
            await enqueueVideoJobWorkTx(tx, {
                projectPublicId: ctx.projectPublicId,
                jobId: ctx.job.id,
                jobPublicId: ctx.job.publicId,
                delayMs: 2_000,
            });
            return { action: "defer" as const };
        }
        return { action: "cancel" as const, providerTaskId: ctx.job.providerTaskId };
    });
    if (check.action !== "cancel") return;
    if (check.providerTaskId && gateway.isConfigured()) {
        await gateway.cancelTask(check.providerTaskId).catch((err) => {
            deps.logger.warn({ err, job_id: jobPublicId }, "video_remote_cancel_failed");
        });
    }
    const now = new Date();
    await deps.db.transaction((tx) => finalizeCancelledJobTx(tx, jobPublicId, now));
}

async function downloadAndCompleteVideo(
    deps: VideoJobRunnerDeps,
    gateway: VideoGateway,
    objectStore: ObjectStore,
    jobPublicId: string,
    videoUrl: string,
    rawUsage?: Record<string, unknown>,
): Promise<void> {
    const endpoint = gateway.getEndpoint()!;
    const claimed = await deps.db.transaction(async (tx) => {
        const locked = await loadJobContextTx(tx, jobPublicId);
        if (!locked || locked.job.status !== "generating") return false;
        await tx
            .update(mediaGenerationJobs)
            .set({ status: "downloading", nextPollAt: null, updatedAt: new Date() })
            .where(eq(mediaGenerationJobs.id, locked.job.id));
        return true;
    });
    if (!claimed) return;

    let stored;
    try {
        stored = await gateway.downloadToStore(videoUrl, objectStore);
    } catch (error) {
        const providerErr = error instanceof ProviderRequestError ? error : null;
        const code = providerErr?.operationErrorCode ?? "VIDEO_GENERATION_FAILED";
        const msg = error instanceof Error ? error.message : "Failed to download generated video.";
        await failVideoJob(deps.db, jobPublicId, code, msg, "pending_reconciliation");
        return;
    }

    try {
        await deps.db.transaction((tx) =>
            commitCompletedVideoTx(tx, jobPublicId, stored, endpoint, rawUsage),
        );
    } catch (error) {
        await objectStore.remove(stored.storageKey).catch(() => {});
        if (error instanceof Error && error.message === "JOB_NOT_DOWNLOADING") return;
        throw error;
    }
}

async function scheduleNextPollTx(
    db: AppDatabase,
    jobPublicId: string,
    pollIntervalMs: number,
): Promise<void> {
    await db.transaction(async (tx) => {
        const locked = await loadJobContextTx(tx, jobPublicId);
        if (!locked || locked.job.status !== "generating") return;
        const nextAttempts = locked.job.pollAttempts + 1;
        const delayMs = Math.min(30_000, pollIntervalMs * Math.min(3, nextAttempts));
        await tx
            .update(mediaGenerationJobs)
            .set({
                pollAttempts: nextAttempts,
                nextPollAt: new Date(Date.now() + delayMs),
                updatedAt: new Date(),
            })
            .where(eq(mediaGenerationJobs.id, locked.job.id));
        await enqueueVideoJobWorkTx(tx, {
            projectPublicId: locked.projectPublicId,
            jobId: locked.job.id,
            jobPublicId: locked.job.publicId,
            delayMs,
        });
    });
}

async function claimGeneratingForPollTx(
    db: AppDatabase,
    jobPublicId: string,
): Promise<LoadedJobContext | null> {
    return db.transaction(async (tx) => {
        const locked = await loadJobContextTx(tx, jobPublicId);
        if (!locked || locked.job.status !== "generating" || !locked.job.providerTaskId)
            return null;
        await tx
            .update(mediaGenerationJobs)
            .set({ nextPollAt: new Date(Date.now() + 30_000), updatedAt: new Date() })
            .where(eq(mediaGenerationJobs.id, locked.job.id));
        return locked;
    });
}

async function handlePollPhase(
    deps: VideoJobRunnerDeps,
    gateway: VideoGateway,
    objectStore: ObjectStore,
    jobPublicId: string,
): Promise<void> {
    const endpoint = gateway.getEndpoint();
    if (!endpoint) return;
    const ctx = await claimGeneratingForPollTx(deps.db, jobPublicId);
    if (!ctx) return;

    const elapsedMs = ctx.job.submittedAt ? Date.now() - ctx.job.submittedAt.getTime() : 0;
    if (elapsedMs > endpoint.maxWaitMs) {
        await failVideoJob(
            deps.db,
            jobPublicId,
            "VIDEO_GENERATION_FAILED",
            `Video generation timed out after ${Math.round(endpoint.maxWaitMs / 1000)}s.`,
            "pending_reconciliation",
        );
        return;
    }
    const poll = await gateway.pollTask(ctx.job.providerTaskId!);
    if (poll.status === "queued" || poll.status === "running") {
        await scheduleNextPollTx(deps.db, jobPublicId, endpoint.pollIntervalMs);
        return;
    }
    if (poll.status === "succeeded" && poll.videoUrl) {
        await downloadAndCompleteVideo(
            deps,
            gateway,
            objectStore,
            jobPublicId,
            poll.videoUrl,
            poll.rawUsage,
        );
        return;
    }
    await failVideoJob(
        deps.db,
        jobPublicId,
        "VIDEO_GENERATION_FAILED",
        poll.errorMessage ?? `Upstream video task ended with status '${poll.status}'.`,
        "pending_reconciliation",
    );
}

export async function processVideoGenerationJob(
    deps: VideoJobRunnerDeps,
    payload: VideoJobPayload,
): Promise<void> {
    const gateway = deps.videoGateway ?? createDefaultVideoGateway(deps.env);
    const objectStore = deps.objectStore ?? createLocalObjectStore(deps.env.AB_DATA_ROOT);
    const [row] = await deps.db
        .select({ status: mediaGenerationJobs.status })
        .from(mediaGenerationJobs)
        .where(eq(mediaGenerationJobs.publicId, payload.jobPublicId))
        .limit(1);
    if (!row || isTerminalMediaJobStatus(row.status)) return;
    if (row.status === "queued")
        await handleSubmitPhase(deps, gateway, objectStore, payload.jobPublicId);
    else if (row.status === "cancelling")
        await handleCancelPhase(deps, gateway, payload.jobPublicId);
    else if (row.status === "generating")
        await handlePollPhase(deps, gateway, objectStore, payload.jobPublicId);
}
