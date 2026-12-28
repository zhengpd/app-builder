import { and, eq, inArray, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { designCardMetadataSchema } from "@app-builder/contracts";
import { createDefaultImageGateway, type ImageGateway } from "../agents/image-gateway.js";
import { ProviderRequestError, type ModelGateway } from "../agents/model-gateway.js";
import type { BackendEnv } from "../config/env.js";
import {
    insertGeneratedAssetTx,
    validateGeneratedImageBuffer,
} from "../domains/assets/asset-service.js";
import { AppError } from "../domains/errors.js";
import { appendOperationEvent } from "../domains/operations/operation-service.js";
import { sha256Hex } from "../infrastructure/crypto.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    artifacts,
    conversations,
    operationInstructions,
    projectOperations,
    projectVersions,
} from "../infrastructure/db/schema/index.js";
import type { DatabaseTransaction } from "../infrastructure/db/tx.js";
import {
    createLocalObjectStore,
    type ObjectStore,
} from "../infrastructure/storage/local-object-store.js";
import {
    buildDesignerSpecMessages,
    designLogicalKey,
    designSpecSchema,
    extractJsonPayload,
    loadDesignHistoryContext,
    type DesignSpec,
} from "./design-preview-prompt.js";
import {
    assertExecutionFence,
    assertOperationClaim,
    ExecutionLeaseLost,
} from "./execution-fence.js";
import { hasDispatchedImageGeneration, trackImageAttempt } from "./image-attempt-ledger.js";
import type { RuntimeIntent } from "./intent/runtime.js";
import { trackModelAttempt, type ModelRequestCeilings } from "./model-attempt-ledger.js";
import { checkOperationControlState, type LoadedOpContext } from "./operation-loop.js";
import { appendAssistantMessage, transitionOperationStatus } from "./orchestration-helpers.js";
import {
    finalizeRoleTaskInTransaction,
    runTrackedRoleTask,
    type TrackedTaskHandles,
} from "./role-orchestrator.js";

export { designLogicalKey, designSpecSchema, type DesignSpec };

export interface DesignPreviewRunnerDeps {
    readonly env: BackendEnv;
    readonly db: AppDatabase;
    readonly objectStore?: ObjectStore;
    readonly imageGateway?: ImageGateway;
}

async function generateStructuredDesignSpec(
    db: AppDatabase,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    handles: TrackedTaskHandles,
    history: Awaited<ReturnType<typeof loadDesignHistoryContext>>,
    steerNotes: readonly string[],
    requestCeilings: ModelRequestCeilings,
): Promise<DesignSpec> {
    const completion = await gateway.complete(
        {
            purpose: "planning",
            messages: buildDesignerSpecMessages(ctx, history, steerNotes),
            maxOutputTokens: 1600,
            trackAttempt: trackModelAttempt({
                db,
                ctx,
                purpose: "planning",
                taskId: handles.taskId,
                executionId: handles.executionId,
                requestCeilings,
            }),
        },
        ctx.runSignal,
    );
    try {
        return designSpecSchema.parse(extractJsonPayload(completion.text));
    } catch (error) {
        throw new ProviderRequestError({
            message: `Designer produced an invalid DesignSpec JSON payload: ${error instanceof Error ? error.message : String(error)}`,
            retryable: false,
            requestDispatched: true,
            operationErrorCode: "IMAGE_GENERATION_FAILED",
        });
    }
}

async function deferLateInstructionsOnDesignCommit(
    tx: DatabaseTransaction,
    ctx: LoadedOpContext,
    now: Date,
): Promise<void> {
    const rows = await tx
        .update(operationInstructions)
        .set({ status: "deferred_after_commit", updatedAt: now })
        .where(
            and(
                eq(operationInstructions.operationId, ctx.operation.id),
                inArray(operationInstructions.status, ["pending", "evaluating"]),
            ),
        )
        .returning({ publicId: operationInstructions.publicId });
    for (const row of rows) {
        await appendOperationEvent(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            eventType: "instruction.resolved",
            visibility: "user",
            payload: {
                operationId: ctx.operation.publicId,
                instructionId: row.publicId,
                status: "deferred_after_commit",
            },
        });
    }
}

async function resolvePublicBaseVersionId(
    tx: DatabaseTransaction,
    baseVersionId: bigint | null,
): Promise<string | null> {
    if (baseVersionId === null) return null;
    const [row] = await tx
        .select({ publicId: projectVersions.publicId })
        .from(projectVersions)
        .where(eq(projectVersions.id, baseVersionId))
        .limit(1);
    return row?.publicId ?? null;
}

interface DesignCommitInput {
    readonly logicalKey: string;
    readonly spec: DesignSpec;
    readonly assetData: Buffer;
    readonly assetMimeType: string;
    readonly storageKey: string;
    readonly imageProvider: string;
    readonly imageModel: string;
    readonly imageSize?: string;
    readonly parentDesignPublicId?: string;
}

async function persistAssetAndDesignArtifactTx(
    tx: DatabaseTransaction,
    ctx: LoadedOpContext,
    handles: TrackedTaskHandles,
    input: DesignCommitInput,
) {
    const ext = input.assetMimeType === "image/jpeg" ? "jpg" : "png";
    const savedAsset = await insertGeneratedAssetTx(tx, {
        workspaceId: ctx.project.workspaceId,
        projectId: ctx.project.id,
        createdByUserId: ctx.operation.initiatedByUserId,
        originalFilename: `design-preview-${Date.now()}.${ext}`,
        storageKey: input.storageKey,
        data: input.assetData,
    });
    const [revRow] = await tx
        .select({ maxRev: sql<number>`coalesce(max(${artifacts.revision}), 0)::int` })
        .from(artifacts)
        .where(
            and(
                eq(artifacts.projectId, ctx.project.id),
                eq(artifacts.logicalKey, input.logicalKey),
            ),
        );
    const revision = (revRow?.maxRev ?? 0) + 1;
    const promptDigest = sha256Hex(input.spec.mockupPrompt).slice(0, 16);
    const contentJson = {
        ...input.spec,
        assetPublicId: savedAsset.publicId,
        assetMimeType: savedAsset.mimeType,
        imageProvider: input.imageProvider,
        imageModel: input.imageModel,
        ...(input.imageSize ? { imageSize: input.imageSize } : {}),
        ...(input.parentDesignPublicId
            ? { parentDesignArtifactId: input.parentDesignPublicId }
            : {}),
        promptDigest,
        userRequest: ctx.userPrompt.slice(0, 1000),
    };
    const artifactPublicId = nanoid(21);
    await tx.insert(artifacts).values({
        publicId: artifactPublicId,
        projectId: ctx.project.id,
        logicalKey: input.logicalKey,
        revision,
        kind: "design",
        sourceOperationId: ctx.operation.id,
        sourceExecutionId: handles.executionId ?? null,
        baseVersionId: ctx.operation.baseVersionId,
        inputRevision: ctx.operation.inputRevision,
        contentJson,
        sha256: sha256Hex(JSON.stringify(contentJson)),
    });
    return { artifactPublicId, assetPublicId: savedAsset.publicId, revision, promptDigest };
}

async function commitDesignPreviewAtomically(
    db: AppDatabase,
    ctx: LoadedOpContext,
    handles: TrackedTaskHandles,
    input: DesignCommitInput,
): Promise<void> {
    const now = new Date();
    await db.transaction(async (tx) => {
        // Lock conversations before project_operations to match the global lock order and prevent 40P01 deadlocks.
        await tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(eq(conversations.id, ctx.conversation.id))
            .for("update");
        await tx
            .select({ id: projectOperations.id })
            .from(projectOperations)
            .where(eq(projectOperations.id, ctx.operation.id))
            .for("update");
        await assertOperationClaim(tx, ctx.operation.id, ctx.workerId);
        if (handles.executionId !== undefined) {
            await assertExecutionFence(tx, ctx.operation.id, handles.executionId);
        }
        await deferLateInstructionsOnDesignCommit(tx, ctx, now);
        const saved = await persistAssetAndDesignArtifactTx(tx, ctx, handles, input);
        const publicBaseVersion = await resolvePublicBaseVersionId(tx, ctx.operation.baseVersionId);
        await appendOperationEvent(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            eventType: "artifact.created",
            visibility: "user",
            payload: {
                operationId: ctx.operation.publicId,
                artifactId: saved.artifactPublicId,
                kind: "design",
            },
        });
        const cardMetadata = designCardMetadataSchema.parse({
            designArtifactId: saved.artifactPublicId,
            revision: saved.revision,
            assetId: saved.assetPublicId,
            baseVersionId: publicBaseVersion,
            summary: input.spec.summary,
            designTokensPreview: input.spec.designTokens,
            promptDigest: saved.promptDigest,
            ...(input.parentDesignPublicId
                ? { parentDesignArtifactId: input.parentDesignPublicId }
                : {}),
        });
        await appendAssistantMessage(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            conversationId: ctx.conversation.id,
            conversationPublicId: ctx.conversation.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            type: "design_card",
            content: input.spec.summary,
            metadata: cardMetadata,
        });
        await finalizeRoleTaskInTransaction(tx, ctx, handles);
        const transitioned = await transitionOperationStatus(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            kind: ctx.operation.kind,
            status: "succeeded",
            phase: null,
            markFinished: true,
            expectedStatus: "running",
            expectedWorkerId: ctx.workerId,
        });
        if (!transitioned) throw new ExecutionLeaseLost();
    });
}

async function prepareSpecWithSteerCheck(
    db: AppDatabase,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    handles: TrackedTaskHandles,
    history: Awaited<ReturnType<typeof loadDesignHistoryContext>>,
    requestCeilings: ModelRequestCeilings,
): Promise<{ stopped: true } | { stopped: false; spec: DesignSpec }> {
    // Pass current taskId/executionId so in-scope steer advances this task's inputRevision instead of cancelling it.
    const point = { taskId: handles.taskId, executionId: handles.executionId };
    const steerNotes: string[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const before = await checkOperationControlState(db, ctx, undefined, point);
        if (before.stopped) return { stopped: true };
        steerNotes.push(...before.steerMessages);
        const spec = await generateStructuredDesignSpec(
            db,
            ctx,
            gateway,
            handles,
            history,
            steerNotes,
            requestCeilings,
        );
        const afterSpec = await checkOperationControlState(db, ctx, undefined, point);
        if (afterSpec.stopped) return { stopped: true };
        if (afterSpec.steerMessages.length === 0) return { stopped: false, spec };
        steerNotes.push(...afterSpec.steerMessages);
    }
    const spec = await generateStructuredDesignSpec(
        db,
        ctx,
        gateway,
        handles,
        history,
        steerNotes,
        requestCeilings,
    );
    const finalControl = await checkOperationControlState(db, ctx, undefined, point);
    if (finalControl.stopped) return { stopped: true };
    return { stopped: false, spec };
}

export async function runDesignPreviewOperation(
    deps: DesignPreviewRunnerDeps,
    ctx: LoadedOpContext,
    gateway: ModelGateway,
    intent: RuntimeIntent,
    requestCeilings: ModelRequestCeilings,
): Promise<void> {
    if (await hasDispatchedImageGeneration(deps.db, ctx.operation.id)) {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message:
                "A dispatched image generation already exists for this operation and cannot be replayed.",
        });
    }
    const transitioned = await transitionOperationStatus(deps.db, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        kind: ctx.operation.kind,
        status: "running",
        phase: "designing",
        expectedStatus: "running",
        expectedWorkerId: ctx.workerId,
    });
    if (!transitioned) return;

    const imageGateway = deps.imageGateway ?? createDefaultImageGateway(deps.env);
    if (!imageGateway.isConfigured()) {
        throw new ProviderRequestError({
            retryable: false,
            requestDispatched: false,
            operationErrorCode: "IMAGE_GENERATION_UNCONFIGURED",
            message:
                "Image generation is not configured. Configure AB_IMAGE_PROVIDER and provider credentials.",
        });
    }
    const objectStore = deps.objectStore ?? createLocalObjectStore(deps.env.AB_DATA_ROOT);

    await runTrackedRoleTask(
        deps.db,
        ctx,
        {
            role: "designer",
            kind: "design_preview",
            title: intent.parentDesignArtifactId
                ? "Revise Design Preview"
                : "Generate Design Preview",
            goal: ctx.userPrompt,
        },
        async (handles) => {
            const history = await loadDesignHistoryContext(
                deps.db,
                ctx,
                intent.parentDesignArtifactId,
            );
            const specRes = await prepareSpecWithSteerCheck(
                deps.db,
                ctx,
                gateway,
                handles,
                history,
                requestCeilings,
            );
            if (specRes.stopped) return { stopped: true };
            ctx.runSignal?.throwIfAborted();
            const generated = await imageGateway.generate(
                {
                    prompt: specRes.spec.mockupPrompt,
                    trackAttempt: trackImageAttempt({
                        db: deps.db,
                        ctx,
                        taskId: handles.taskId,
                        executionId: handles.executionId,
                        requestCeilings,
                    }),
                },
                ctx.runSignal,
            );
            const detectedMime = validateGeneratedImageBuffer(generated.data);
            const storageKey = await objectStore.put(generated.data, "generated");
            try {
                await commitDesignPreviewAtomically(deps.db, ctx, handles, {
                    logicalKey: history.logicalKey,
                    spec: specRes.spec,
                    assetData: generated.data,
                    assetMimeType: detectedMime,
                    storageKey,
                    imageProvider: generated.provider,
                    imageModel: generated.modelName,
                    imageSize: generated.size,
                    parentDesignPublicId: history.parentDesign?.publicId,
                });
            } catch (error) {
                await objectStore.remove(storageKey).catch(() => {});
                throw error;
            }
            return { alreadyFinalized: true };
        },
    );
}
