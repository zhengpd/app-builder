import { and, desc, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { CreateVideoJobRequest, MediaJobStatus, VideoJobDto } from "@app-builder/contracts";
import type { BackendEnv } from "../../config/env.js";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import {
    conversations,
    mediaGenerationJobs,
    messages,
    projects,
    workspaces,
} from "../../infrastructure/db/schema/index.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import { AppError } from "../errors.js";
import {
    assertVideoProviderConfigured,
    assertVideoQuotasTx,
    buildVideoCardMetadata,
    emitMediaJobUpdatedTx,
    enqueueVideoJobWorkTx,
    hydrateVideoJobDtosTx,
    isTerminalMediaJobStatus,
    resolveFirstFrameAssetTx,
    resolveLineageTx,
    VIDEO_JOB_EVENT_TYPE,
} from "./video-job-helpers.js";

export {
    buildVideoCardMetadata,
    emitMediaJobUpdatedTx,
    enqueueVideoJobWorkTx,
    isTerminalMediaJobStatus,
    VIDEO_JOB_EVENT_TYPE,
};

export interface CreateVideoJobInput {
    readonly workspaceId: bigint;
    readonly userId: bigint;
    readonly projectPublicId: string;
    readonly conversationPublicId: string;
    readonly request: CreateVideoJobRequest;
    readonly idempotencyKey: string;
}

async function lockCreateTargetsTx(tx: DatabaseTransaction, input: CreateVideoJobInput) {
    await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, input.workspaceId))
        .for("update");
    const [project] = await tx
        .select()
        .from(projects)
        .where(
            and(
                eq(projects.publicId, input.projectPublicId),
                eq(projects.workspaceId, input.workspaceId),
            ),
        )
        .for("update");
    if (!project || project.status !== "active") {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const [conv] = await tx
        .select()
        .from(conversations)
        .where(
            and(
                eq(conversations.publicId, input.conversationPublicId),
                eq(conversations.projectId, project.id),
            ),
        )
        .for("update");
    if (!conv) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Conversation not found",
        });
    }
    if (conv.status === "archived") {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: "Cannot create video generation job in an archived conversation.",
        });
    }
    return { project, conv };
}

async function insertCardMessageTx(
    tx: DatabaseTransaction,
    projectId: bigint,
    convId: bigint,
    prompt: string,
    cardMeta: ReturnType<typeof buildVideoCardMetadata>,
    now: Date,
) {
    const [updatedConv] = await tx
        .update(conversations)
        .set({
            nextMessageSequence: sql`${conversations.nextMessageSequence} + 1`,
            lastMessageAt: now,
            updatedAt: now,
        })
        .where(eq(conversations.id, convId))
        .returning({ nextSeq: conversations.nextMessageSequence });
    const [msg] = await tx
        .insert(messages)
        .values({
            publicId: nanoid(21),
            projectId,
            conversationId: convId,
            sequence: updatedConv!.nextSeq - 1n,
            role: "assistant",
            type: "video_card",
            status: "completed",
            content: prompt,
            metadata: cardMeta,
            operationId: null,
        })
        .returning();
    return msg!;
}

async function insertJobRowTx(
    tx: DatabaseTransaction,
    params: {
        input: CreateVideoJobInput;
        projectId: bigint;
        conversationId: bigint;
        messageId: bigint;
        jobPublicId: string;
        providerCfg: { provider: "volcengine_seedance" | "mock"; modelName: string };
        firstFrameId: bigint | null;
        lineage: Awaited<ReturnType<typeof resolveLineageTx>>;
        now: Date;
    },
) {
    const [job] = await tx
        .insert(mediaGenerationJobs)
        .values({
            publicId: params.jobPublicId,
            workspaceId: params.input.workspaceId,
            projectId: params.projectId,
            conversationId: params.conversationId,
            createdByUserId: params.input.userId,
            messageId: params.messageId,
            logicalKey: params.lineage.logicalKey,
            revision: params.lineage.revision,
            parentJobId: params.lineage.parentJobId,
            mediaKind: "video",
            prompt: params.input.request.prompt,
            firstFrameAssetId: params.firstFrameId,
            durationSec: params.input.request.durationSec,
            resolution: params.input.request.resolution,
            aspectRatio: params.input.request.aspectRatio,
            outputFormat: "mp4",
            generateAudio: params.input.request.generateAudio,
            idempotencyKey: params.input.idempotencyKey,
            status: "queued",
            provider: params.providerCfg.provider,
            modelName: params.providerCfg.modelName,
            posterAssetId: params.firstFrameId,
            nextPollAt: params.now,
            createdAt: params.now,
            updatedAt: params.now,
        })
        .returning();
    return job!;
}

interface InsertJobAndCardParams {
    input: CreateVideoJobInput;
    project: typeof projects.$inferSelect;
    conv: typeof conversations.$inferSelect;
    providerCfg: { provider: "volcengine_seedance" | "mock"; modelName: string };
    firstFrame: { id: bigint; publicId: string } | null;
    lineage: Awaited<ReturnType<typeof resolveLineageTx>>;
}

function buildInitialCardMeta(params: InsertJobAndCardParams, jobPublicId: string) {
    const { input, firstFrame, lineage } = params;
    return buildVideoCardMetadata({
        jobPublicId,
        logicalKey: lineage.logicalKey,
        revision: lineage.revision,
        status: "queued",
        prompt: input.request.prompt,
        durationSec: input.request.durationSec,
        resolution: input.request.resolution,
        aspectRatio: input.request.aspectRatio,
        generateAudio: input.request.generateAudio,
        posterAssetId: firstFrame?.publicId ?? null,
        parentVideoJobId: lineage.parentPublicId,
    });
}

async function insertJobAndCardTx(
    tx: DatabaseTransaction,
    params: InsertJobAndCardParams,
): Promise<VideoJobDto> {
    const { input, project, conv, providerCfg, firstFrame, lineage } = params;
    const now = new Date();
    const jobPublicId = nanoid(21);
    const cardMeta = buildInitialCardMeta(params, jobPublicId);
    const msg = await insertCardMessageTx(
        tx,
        project.id,
        conv.id,
        input.request.prompt,
        cardMeta,
        now,
    );
    const job = await insertJobRowTx(tx, {
        input,
        projectId: project.id,
        conversationId: conv.id,
        messageId: msg.id,
        jobPublicId,
        providerCfg,
        firstFrameId: firstFrame?.id ?? null,
        lineage,
        now,
    });
    await enqueueVideoJobWorkTx(tx, {
        projectPublicId: project.publicId,
        jobId: job.id,
        jobPublicId: job.publicId,
    });
    await emitMediaJobUpdatedTx(tx, {
        projectPublicId: project.publicId,
        conversationPublicId: conv.publicId,
        messageId: msg.id,
        messagePublicId: msg.publicId,
        jobId: job.id,
        jobPublicId: job.publicId,
        metadata: cardMeta,
        now,
    });
    const [dto] = await hydrateVideoJobDtosTx(tx, [job], project.publicId);
    return dto!;
}

async function findIdempotentReplayTx(
    tx: DatabaseTransaction,
    projectId: bigint,
    projectPublicId: string,
    convId: bigint,
    input: CreateVideoJobInput,
): Promise<VideoJobDto | null> {
    const [existing] = await tx
        .select()
        .from(mediaGenerationJobs)
        .where(
            and(
                eq(mediaGenerationJobs.projectId, projectId),
                eq(mediaGenerationJobs.idempotencyKey, input.idempotencyKey),
            ),
        )
        .limit(1);
    if (!existing) return null;
    if (existing.conversationId !== convId || existing.prompt !== input.request.prompt) {
        throw new AppError({
            statusCode: 409,
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency key already used for a different video request.",
        });
    }
    const [dto] = await hydrateVideoJobDtosTx(tx, [existing], projectPublicId);
    return dto!;
}

async function createVideoJobTx(
    tx: DatabaseTransaction,
    env: BackendEnv,
    input: CreateVideoJobInput,
    providerCfg: { provider: "volcengine_seedance" | "mock"; modelName: string },
): Promise<{ job: VideoJobDto; replayed: boolean }> {
    const { project, conv } = await lockCreateTargetsTx(tx, input);
    const replayed = await findIdempotentReplayTx(tx, project.id, project.publicId, conv.id, input);
    if (replayed) return { job: replayed, replayed: true };
    await assertVideoQuotasTx(tx, env, input.workspaceId, project.id);
    const firstFrame = await resolveFirstFrameAssetTx(
        tx,
        input.workspaceId,
        project.id,
        input.request.firstFrameAssetId,
    );
    const lineage = await resolveLineageTx(
        tx,
        project.id,
        conv.id,
        conv.publicId,
        input.request.parentJobId,
    );
    const job = await insertJobAndCardTx(tx, {
        input,
        project,
        conv,
        providerCfg,
        firstFrame,
        lineage,
    });
    return { job, replayed: false };
}

export async function createVideoGenerationJob(
    db: AppDatabase,
    env: BackendEnv,
    input: CreateVideoJobInput,
): Promise<{ job: VideoJobDto; replayed: boolean }> {
    const providerCfg = assertVideoProviderConfigured(env);
    return db.transaction((tx) => createVideoJobTx(tx, env, input, providerCfg));
}

async function findOwnedProjectTx(
    tx: DatabaseTransaction,
    workspaceId: bigint,
    projectPublicId: string,
) {
    const [project] = await tx
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    return project;
}

export async function getVideoGenerationJob(
    db: AppDatabase,
    workspaceId: bigint,
    projectPublicId: string,
    jobPublicId: string,
): Promise<VideoJobDto> {
    return db.transaction(async (tx) => {
        const project = await findOwnedProjectTx(tx, workspaceId, projectPublicId);
        const [job] = await tx
            .select()
            .from(mediaGenerationJobs)
            .where(
                and(
                    eq(mediaGenerationJobs.publicId, jobPublicId),
                    eq(mediaGenerationJobs.projectId, project.id),
                ),
            )
            .limit(1);
        if (!job) {
            throw new AppError({
                statusCode: 404,
                code: "NOT_FOUND",
                message: "Video generation job not found",
            });
        }
        const [dto] = await hydrateVideoJobDtosTx(tx, [job], project.publicId);
        return dto!;
    });
}

function dtoToCardMetadata(dto: VideoJobDto) {
    return buildVideoCardMetadata({
        jobPublicId: dto.id,
        logicalKey: dto.logicalKey,
        revision: dto.revision,
        status: dto.status,
        prompt: dto.prompt,
        durationSec: dto.durationSec,
        resolution: dto.resolution,
        aspectRatio: dto.aspectRatio,
        generateAudio: dto.generateAudio,
        assetId: dto.assetId,
        posterAssetId: dto.posterAssetId,
        sizeBytes: dto.sizeBytes,
        softSizeWarning: dto.softSizeWarning,
        errorCode: dto.errorCode,
        errorMessage: dto.errorMessage,
        parentVideoJobId: dto.parentJobId,
    });
}

async function lockVideoJobForUpdateTx(
    tx: DatabaseTransaction,
    projectId: bigint,
    jobPublicId: string,
) {
    const [job] = await tx
        .select()
        .from(mediaGenerationJobs)
        .where(
            and(
                eq(mediaGenerationJobs.publicId, jobPublicId),
                eq(mediaGenerationJobs.projectId, projectId),
            ),
        )
        .for("update");
    if (!job) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Video generation job not found",
        });
    }
    return job;
}

async function cancelVideoJobTx(
    tx: DatabaseTransaction,
    workspaceId: bigint,
    projectPublicId: string,
    jobPublicId: string,
): Promise<VideoJobDto> {
    const project = await findOwnedProjectTx(tx, workspaceId, projectPublicId);
    const job = await lockVideoJobForUpdateTx(tx, project.id, jobPublicId);
    if (isTerminalMediaJobStatus(job.status) || job.status === "cancelling") {
        const [dto] = await hydrateVideoJobDtosTx(tx, [job], project.publicId);
        return dto!;
    }
    const now = new Date();
    const immediateCancel = job.status === "queued" && !job.providerTaskId;
    const nextStatus: MediaJobStatus = immediateCancel ? "cancelled" : "cancelling";
    const [updated] = await tx
        .update(mediaGenerationJobs)
        .set({
            status: nextStatus,
            finishedAt: immediateCancel ? now : null,
            nextPollAt: immediateCancel ? null : now,
            updatedAt: now,
        })
        .where(eq(mediaGenerationJobs.id, job.id))
        .returning();
    const [dto] = await hydrateVideoJobDtosTx(tx, [updated!], project.publicId);
    await emitMediaJobUpdatedTx(tx, {
        projectPublicId: project.publicId,
        conversationPublicId: dto!.conversationId,
        messageId: job.messageId,
        messagePublicId: dto!.messageId,
        jobId: job.id,
        jobPublicId: job.publicId,
        metadata: dtoToCardMetadata(dto!),
        now,
    });
    if (!immediateCancel) {
        await enqueueVideoJobWorkTx(tx, {
            projectPublicId: project.publicId,
            jobId: job.id,
            jobPublicId: job.publicId,
        });
    }
    return dto!;
}

export async function cancelVideoGenerationJob(
    db: AppDatabase,
    workspaceId: bigint,
    projectPublicId: string,
    jobPublicId: string,
): Promise<VideoJobDto> {
    return db.transaction((tx) => cancelVideoJobTx(tx, workspaceId, projectPublicId, jobPublicId));
}

export async function listProjectVideoJobs(
    db: AppDatabase,
    workspaceId: bigint,
    projectPublicId: string,
): Promise<VideoJobDto[]> {
    return db.transaction(async (tx) => {
        const project = await findOwnedProjectTx(tx, workspaceId, projectPublicId);
        const rows = await tx
            .select()
            .from(mediaGenerationJobs)
            .where(eq(mediaGenerationJobs.projectId, project.id))
            .orderBy(desc(mediaGenerationJobs.createdAt))
            .limit(50);
        return hydrateVideoJobDtosTx(tx, rows, project.publicId);
    });
}
