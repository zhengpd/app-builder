import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
    videoCardMetadataSchema,
    type MediaJobStatus,
    type VideoAspectRatio,
    type VideoJobDto,
    type VideoResolution,
} from "@app-builder/contracts";
import type { BackendEnv } from "../../config/env.js";
import {
    assets,
    conversations,
    mediaGenerationJobs,
    messages,
    operationInteractions,
    outboxEvents,
} from "../../infrastructure/db/schema/index.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import { AppError } from "../errors.js";

export const VIDEO_JOB_EVENT_TYPE = "media.video_job";
const TERMINAL_STATUSES = new Set<string>(["ready", "failed", "cancelled"]);

export function isTerminalMediaJobStatus(status: string): boolean {
    return TERMINAL_STATUSES.has(status);
}

export function assertVideoProviderConfigured(env: BackendEnv): {
    provider: "volcengine_seedance" | "mock";
    modelName: string;
} {
    if (env.AB_VIDEO_PROVIDER === "none") {
        throw new AppError({
            statusCode: 422,
            code: "VIDEO_GENERATION_UNCONFIGURED",
            message:
                "Video generation is not enabled in this environment. You can use a static hero image or upload your own video.",
        });
    }
    if (env.AB_VIDEO_PROVIDER === "volcengine_seedance" && !env.VOLCENGINE_ARK_API_KEY.trim()) {
        throw new AppError({
            statusCode: 422,
            code: "VIDEO_GENERATION_UNCONFIGURED",
            message: "Video generation provider credentials are not configured.",
        });
    }
    return { provider: env.AB_VIDEO_PROVIDER, modelName: env.AB_VIDEO_MODEL };
}

export async function resolveFirstFrameAssetTx(
    tx: DatabaseTransaction,
    workspaceId: bigint,
    projectId: bigint,
    firstFrameAssetPublicId?: string,
): Promise<{ id: bigint; publicId: string } | null> {
    if (!firstFrameAssetPublicId) return null;
    const [asset] = await tx
        .select()
        .from(assets)
        .where(
            and(eq(assets.publicId, firstFrameAssetPublicId), eq(assets.workspaceId, workspaceId)),
        )
        .limit(1);
    const belongsToProject = asset && (asset.projectId === null || asset.projectId === projectId);
    if (!belongsToProject || asset.status !== "ready" || !asset.mimeType.startsWith("image/")) {
        throw new AppError({
            statusCode: 400,
            code: "VALIDATION_ERROR",
            message: "First-frame reference must be a ready image asset belonging to this project.",
        });
    }
    if (asset.source === "preview_screenshot") {
        const [confirmed] = await tx
            .select({ id: operationInteractions.id })
            .from(operationInteractions)
            .where(
                and(
                    eq(operationInteractions.projectId, projectId),
                    eq(operationInteractions.kind, "screenshot_confirmation"),
                    eq(operationInteractions.status, "answered"),
                    sql`${operationInteractions.bindingSnapshot} ->> 'screenshot_digest' = ${asset.sha256}`,
                ),
            )
            .limit(1);
        if (!confirmed) {
            throw new AppError({
                statusCode: 403,
                code: "FORBIDDEN",
                message:
                    "Preview screenshot requires explicit confirmation before video generation.",
            });
        }
    }
    return { id: asset.id, publicId: asset.publicId };
}

export async function resolveLineageTx(
    tx: DatabaseTransaction,
    projectId: bigint,
    conversationId: bigint,
    conversationPublicId: string,
    parentJobPublicId?: string,
) {
    if (!parentJobPublicId) {
        return {
            logicalKey: `video:conv:${conversationPublicId}:${nanoid(8)}`,
            revision: 1,
            parentJobId: null as bigint | null,
            parentPublicId: null as string | null,
        };
    }
    const [parent] = await tx
        .select()
        .from(mediaGenerationJobs)
        .where(
            and(
                eq(mediaGenerationJobs.publicId, parentJobPublicId),
                eq(mediaGenerationJobs.projectId, projectId),
                eq(mediaGenerationJobs.conversationId, conversationId),
            ),
        )
        .limit(1);
    if (!parent) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Parent video generation job not found.",
        });
    }
    const [revRow] = await tx
        .select({ maxRev: sql<number>`coalesce(max(${mediaGenerationJobs.revision}), 0)::int` })
        .from(mediaGenerationJobs)
        .where(
            and(
                eq(mediaGenerationJobs.projectId, projectId),
                eq(mediaGenerationJobs.logicalKey, parent.logicalKey),
            ),
        );
    return {
        logicalKey: parent.logicalKey,
        revision: (revRow?.maxRev ?? 0) + 1,
        parentJobId: parent.id,
        parentPublicId: parent.publicId,
    };
}

export async function assertVideoQuotasTx(
    tx: DatabaseTransaction,
    env: BackendEnv,
    workspaceId: bigint,
    projectId: bigint,
): Promise<void> {
    const [activeWs] = await tx
        .select({ cnt: count() })
        .from(mediaGenerationJobs)
        .where(
            and(
                eq(mediaGenerationJobs.workspaceId, workspaceId),
                isNull(mediaGenerationJobs.finishedAt),
            ),
        );
    if ((activeWs?.cnt ?? 0) >= env.AB_VIDEO_MAX_CONCURRENT_PER_WORKSPACE) {
        throw new AppError({
            statusCode: 422,
            code: "VIDEO_GENERATION_QUOTA_EXCEEDED",
            message:
                "A video generation task is already running in this workspace. Wait for it to finish or cancel it first.",
            details: { reason: "WORKSPACE_CONCURRENCY_LIMIT" },
        });
    }
    const [projCount] = await tx
        .select({ cnt: count() })
        .from(mediaGenerationJobs)
        .where(eq(mediaGenerationJobs.projectId, projectId));
    if ((projCount?.cnt ?? 0) >= env.AB_VIDEO_MAX_JOBS_PER_PROJECT) {
        throw new AppError({
            statusCode: 422,
            code: "VIDEO_GENERATION_QUOTA_EXCEEDED",
            message: `This project has reached the maximum of ${env.AB_VIDEO_MAX_JOBS_PER_PROJECT} video generation jobs.`,
            details: { reason: "PROJECT_VIDEO_LIMIT", limit: env.AB_VIDEO_MAX_JOBS_PER_PROJECT },
        });
    }
}

export function buildVideoCardMetadata(input: {
    jobPublicId: string;
    logicalKey: string;
    revision: number;
    status: MediaJobStatus;
    prompt: string;
    durationSec: number;
    resolution: VideoResolution;
    aspectRatio: VideoAspectRatio;
    generateAudio: boolean;
    assetId?: string | null;
    posterAssetId?: string | null;
    sizeBytes?: number | null;
    softSizeWarning?: boolean;
    errorCode?: string | null;
    errorMessage?: string | null;
    parentVideoJobId?: string | null;
}) {
    return videoCardMetadataSchema.parse({
        videoJobId: input.jobPublicId,
        logicalKey: input.logicalKey,
        revision: input.revision,
        status: input.status,
        prompt: input.prompt,
        durationSec: input.durationSec,
        resolution: input.resolution,
        aspectRatio: input.aspectRatio,
        generateAudio: input.generateAudio,
        assetId: input.assetId ?? null,
        posterAssetId: input.posterAssetId ?? null,
        sizeBytes: input.sizeBytes ?? null,
        softSizeWarning: input.softSizeWarning ?? false,
        errorCode: input.errorCode ?? null,
        errorMessage: input.errorMessage ?? null,
        parentVideoJobId: input.parentVideoJobId ?? null,
    });
}

export async function emitMediaJobUpdatedTx(
    tx: DatabaseTransaction,
    input: {
        projectPublicId: string;
        conversationPublicId: string;
        messageId: bigint;
        messagePublicId: string;
        jobId: bigint;
        jobPublicId: string;
        metadata: ReturnType<typeof buildVideoCardMetadata>;
        now?: Date;
    },
): Promise<void> {
    const now = input.now ?? new Date();
    await tx
        .update(messages)
        .set({ metadata: input.metadata, updatedAt: now })
        .where(eq(messages.id, input.messageId));

    await tx.insert(outboxEvents).values({
        eventId: nanoid(24),
        aggregateType: "media_generation_job",
        aggregateId: input.jobId,
        topic: "pubsub:operation-events",
        eventType: "media_job.updated",
        payload: {
            projectPublicId: input.projectPublicId,
            eventType: "media_job.updated",
            data: {
                jobId: input.jobPublicId,
                conversationId: input.conversationPublicId,
                messageId: input.messagePublicId,
                status: input.metadata.status,
                revision: input.metadata.revision,
                assetId: input.metadata.assetId ?? null,
                posterAssetId: input.metadata.posterAssetId ?? null,
                sizeBytes: input.metadata.sizeBytes ?? null,
                softSizeWarning: input.metadata.softSizeWarning ?? false,
                errorCode: input.metadata.errorCode ?? null,
                errorMessage: input.metadata.errorMessage ?? null,
                timestamp: now.toISOString(),
            },
        },
    });
}

export async function enqueueVideoJobWorkTx(
    tx: DatabaseTransaction,
    input: { projectPublicId: string; jobId: bigint; jobPublicId: string; delayMs?: number },
): Promise<void> {
    const nextAttemptAt = new Date(Date.now() + Math.max(0, input.delayMs ?? 0));
    await tx.insert(outboxEvents).values({
        eventId: nanoid(24),
        aggregateType: "media_generation_job",
        aggregateId: input.jobId,
        topic: "queue:background",
        eventType: VIDEO_JOB_EVENT_TYPE,
        nextAttemptAt,
        payload: { projectPublicId: input.projectPublicId, jobPublicId: input.jobPublicId },
    });
}

async function loadHydrationMapsTx(
    tx: DatabaseTransaction,
    rows: ReadonlyArray<typeof mediaGenerationJobs.$inferSelect>,
) {
    const convIds = [...new Set(rows.map((r) => r.conversationId))];
    const msgIds = [...new Set(rows.map((r) => r.messageId))];
    const assetIds = [
        ...new Set(
            rows.flatMap((r) =>
                [r.resultAssetId, r.posterAssetId].filter((id): id is bigint => id !== null),
            ),
        ),
    ];
    const parentIds = [
        ...new Set(rows.map((r) => r.parentJobId).filter((id): id is bigint => id !== null)),
    ];
    const [convRows, msgRows, assetRows, parentRows] = await Promise.all([
        tx
            .select({ id: conversations.id, publicId: conversations.publicId })
            .from(conversations)
            .where(inArray(conversations.id, convIds)),
        tx
            .select({ id: messages.id, publicId: messages.publicId })
            .from(messages)
            .where(inArray(messages.id, msgIds)),
        assetIds.length
            ? tx
                  .select({ id: assets.id, publicId: assets.publicId, sizeBytes: assets.sizeBytes })
                  .from(assets)
                  .where(inArray(assets.id, assetIds))
            : Promise.resolve([]),
        parentIds.length
            ? tx
                  .select({ id: mediaGenerationJobs.id, publicId: mediaGenerationJobs.publicId })
                  .from(mediaGenerationJobs)
                  .where(inArray(mediaGenerationJobs.id, parentIds))
            : Promise.resolve([]),
    ]);
    return {
        convMap: new Map(convRows.map((c) => [c.id, c.publicId])),
        msgMap: new Map(msgRows.map((m) => [m.id, m.publicId])),
        assetMap: new Map(assetRows.map((a) => [a.id, a])),
        parentMap: new Map(parentRows.map((p) => [p.id, p.publicId])),
    };
}

export async function hydrateVideoJobDtosTx(
    tx: DatabaseTransaction,
    rows: ReadonlyArray<typeof mediaGenerationJobs.$inferSelect>,
    projectPublicId: string,
): Promise<VideoJobDto[]> {
    if (rows.length === 0) return [];
    const { convMap, msgMap, assetMap, parentMap } = await loadHydrationMapsTx(tx, rows);
    return rows.map((row) => {
        const resultAsset = row.resultAssetId ? assetMap.get(row.resultAssetId) : undefined;
        const posterAsset = row.posterAssetId ? assetMap.get(row.posterAssetId) : undefined;
        const meta = (row.metadataJson ?? {}) as Record<string, unknown>;
        return {
            id: row.publicId,
            projectId: projectPublicId,
            conversationId: convMap.get(row.conversationId) ?? "",
            messageId: msgMap.get(row.messageId) ?? "",
            logicalKey: row.logicalKey,
            revision: row.revision,
            status: row.status as MediaJobStatus,
            prompt: row.prompt,
            durationSec: row.durationSec,
            resolution: row.resolution as VideoResolution,
            aspectRatio: row.aspectRatio as VideoAspectRatio,
            outputFormat: "mp4",
            generateAudio: row.generateAudio,
            assetId: resultAsset?.publicId ?? null,
            posterAssetId: posterAsset?.publicId ?? null,
            sizeBytes: resultAsset ? Number(resultAsset.sizeBytes) : null,
            softSizeWarning: Boolean(meta.softSizeWarning),
            errorCode: row.errorCode ?? null,
            errorMessage: row.errorMessage ?? null,
            parentJobId: row.parentJobId ? (parentMap.get(row.parentJobId) ?? null) : null,
            createdAt: row.createdAt.toISOString(),
            finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
        };
    });
}
