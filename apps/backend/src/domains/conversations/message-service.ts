import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { createMessageRequestSchema } from "@app-builder/contracts";
import { z } from "zod";
import type { DatabaseExecutor, DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    agentRuns,
    agentTasks,
    artifacts,
    assets,
    conversations,
    messageAssets,
    messages,
    outboxEvents,
    projectOperations,
    projectVersions,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { scheduleConversationSummary } from "./summary-scheduling.js";
import { designLogicalKey } from "../../orchestration/design-preview-runner.js";
import { AppError } from "../errors.js";
import { appendOperationEvent } from "../operations/operation-service.js";
import {
    attachAssets,
    getConversationRow,
    lockActiveProject,
    toMessageDto,
    type AssetDto,
    type ConversationRow,
    type MessageRow,
} from "./conversation-service.js";

type CreateMessageRequest = z.infer<typeof createMessageRequestSchema>;
type ProjectRow = typeof projects.$inferSelect;

async function assertNoActiveWriter(
    tx: DatabaseTransaction,
    projectId: bigint,
    mode: CreateMessageRequest["mode"],
) {
    if (mode === "plan") {
        return;
    }
    const [active] = await tx
        .select({ id: projectOperations.id })
        .from(projectOperations)
        .where(
            and(
                eq(projectOperations.projectId, projectId),
                inArray(projectOperations.kind, ["build", "restore"]),
                isNull(projectOperations.finishedAt),
            ),
        )
        .limit(1);
    if (active) {
        throw new AppError({
            statusCode: 409,
            code: "PROJECT_WRITE_LOCKED",
            message: "Another operation is still running for this project",
        });
    }
}

async function resolveBaseVersionId(
    tx: DatabaseTransaction,
    project: ProjectRow,
    requestedPublicId: string | undefined,
): Promise<bigint | null> {
    if (!requestedPublicId) {
        return project.currentVersionId;
    }
    const [version] = await tx
        .select({ id: projectVersions.id })
        .from(projectVersions)
        .where(
            and(
                eq(projectVersions.projectId, project.id),
                eq(projectVersions.publicId, requestedPublicId),
            ),
        )
        .limit(1);
    if (!version) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Base version not found",
        });
    }
    return version.id;
}

interface ResolvedDesignBindings {
    readonly approvedDesignArtifactId: bigint | null;
    readonly approvedDesignPublicId?: string;
    readonly parentDesignPublicId?: string;
}

async function resolveDesignArtifactBindings(
    tx: DatabaseTransaction,
    project: ProjectRow,
    conversation: ConversationRow,
    input: CreateMessageRequest,
    resolvedBaseVersionId: bigint | null,
): Promise<ResolvedDesignBindings> {
    if (input.approvedDesignArtifactId) {
        if (input.mode === "plan") {
            throw new AppError({
                statusCode: 400,
                code: "VALIDATION_ERROR",
                message: "Implementing from an approved design requires build mode.",
            });
        }
        const [artifact] = await tx
            .select({
                id: artifacts.id,
                publicId: artifacts.publicId,
                baseVersionId: artifacts.baseVersionId,
            })
            .from(artifacts)
            .where(
                and(
                    eq(artifacts.publicId, input.approvedDesignArtifactId),
                    eq(artifacts.projectId, project.id),
                    eq(artifacts.kind, "design"),
                ),
            )
            .limit(1);
        if (!artifact) {
            throw new AppError({
                statusCode: 404,
                code: "NOT_FOUND",
                message: "Approved design artifact not found",
            });
        }
        if (
            artifact.baseVersionId !== project.currentVersionId ||
            artifact.baseVersionId !== resolvedBaseVersionId
        ) {
            throw new AppError({
                statusCode: 409,
                code: "BASE_VERSION_STALE",
                message: "The project version changed after this design preview was generated.",
            });
        }
        return {
            approvedDesignArtifactId: artifact.id,
            approvedDesignPublicId: artifact.publicId,
        };
    }
    if (input.parentDesignArtifactId) {
        const [parent] = await tx
            .select({ publicId: artifacts.publicId })
            .from(artifacts)
            .where(
                and(
                    eq(artifacts.publicId, input.parentDesignArtifactId),
                    eq(artifacts.projectId, project.id),
                    eq(artifacts.logicalKey, designLogicalKey(conversation.publicId)),
                    eq(artifacts.kind, "design"),
                ),
            )
            .limit(1);
        if (!parent) {
            throw new AppError({
                statusCode: 404,
                code: "NOT_FOUND",
                message: "Parent design artifact not found",
            });
        }
        return {
            approvedDesignArtifactId: null,
            parentDesignPublicId: parent.publicId,
        };
    }
    return { approvedDesignArtifactId: null };
}

async function insertFollowUpOperation(
    tx: DatabaseTransaction,
    project: ProjectRow,
    conversation: ConversationRow,
    message: MessageRow,
    userId: bigint,
    input: CreateMessageRequest,
    baseVersionId: bigint | null,
    designBindings: ResolvedDesignBindings,
) {
    const [op] = await tx
        .insert(projectOperations)
        .values({
            publicId: nanoid(21),
            projectId: project.id,
            initiatedByUserId: userId,
            kind: input.mode,
            status: "queued",
            phase: "analyzing",
            baseVersionId,
            expectedCurrentVersionId: project.currentVersionId,
        })
        .returning();
    await tx.update(messages).set({ operationId: op!.id }).where(eq(messages.id, message.id));
    await tx.insert(agentRuns).values({
        operationId: op!.id,
        projectId: project.id,
        conversationId: conversation.id,
        inputMessageId: message.id,
        approvedDesignArtifactId: designBindings.approvedDesignArtifactId,
        orchestratorVersion: "v1",
        runtimeVersion: "v1",
        strategySnapshot: {
            ...(designBindings.parentDesignPublicId
                ? { parentDesignArtifactId: designBindings.parentDesignPublicId }
                : {}),
        },
    });
    await tx.insert(agentTasks).values({
        publicId: nanoid(21),
        projectId: project.id,
        runId: op!.id,
        role: "product_manager",
        kind: input.mode === "plan" ? "plan" : "analyze",
        title: "Analyze follow-up requirement",
        goal: input.content.slice(0, 500),
        status: "ready",
        inputRevision: 1,
    });
    return op!;
}

async function enqueueFollowUpOperation(
    tx: DatabaseTransaction,
    project: ProjectRow,
    op: typeof projectOperations.$inferSelect,
) {
    await appendOperationEvent(tx, {
        projectId: project.id,
        projectPublicId: project.publicId,
        operationId: op.id,
        operationPublicId: op.publicId,
        eventType: "operation.status_changed",
        visibility: "user",
        payload: {
            operationId: op.publicId,
            kind: op.kind,
            status: op.status,
            phase: op.phase,
        },
    });
    await tx.insert(outboxEvents).values({
        eventId: nanoid(24),
        aggregateType: "project_operation",
        aggregateId: op.id,
        topic: "queue:agent-execution",
        eventType: "operation.queued",
        payload: { projectPublicId: project.publicId, operationPublicId: op.publicId },
    });
}

async function bindMessageAssets(
    tx: DatabaseTransaction,
    workspaceId: bigint,
    projectId: bigint,
    messageId: bigint,
    submitted: CreateMessageRequest["assets"],
): Promise<AssetDto[]> {
    const dtos: AssetDto[] = [];
    for (let i = 0; i < submitted.length; i += 1) {
        const item = submitted[i]!;
        const [asset] = await tx
            .select()
            .from(assets)
            .where(and(eq(assets.publicId, item.assetId), eq(assets.workspaceId, workspaceId)))
            .limit(1);
        if (!asset) {
            throw new AppError({
                statusCode: 404,
                code: "NOT_FOUND",
                message: `Asset ${item.assetId} not found`,
            });
        }
        await tx
            .update(assets)
            .set({ projectId, updatedAt: new Date() })
            .where(eq(assets.id, asset.id));
        await tx.insert(messageAssets).values({
            messageId,
            assetId: asset.id,
            usageKind: item.usageKind,
            sortOrder: i,
        });
        dtos.push({
            assetId: asset.publicId,
            usageKind: item.usageKind,
            filename: asset.originalFilename,
            mimeType: asset.mimeType,
        });
    }
    return dtos;
}

async function findDuplicateMessage(
    tx: DatabaseTransaction,
    conversation: ConversationRow,
    clientMessageId: string,
) {
    const [duplicate] = await tx
        .select()
        .from(messages)
        .where(
            and(
                eq(messages.conversationId, conversation.id),
                eq(messages.clientMessageId, clientMessageId),
            ),
        )
        .limit(1);
    if (!duplicate) {
        return null;
    }
    const [op] = duplicate.operationId
        ? await tx
              .select()
              .from(projectOperations)
              .where(eq(projectOperations.id, duplicate.operationId))
              .limit(1)
        : [];
    const assetsDto = await attachAssets(tx, [duplicate]);
    return {
        message: toMessageDto(
            duplicate,
            conversation.publicId,
            op?.publicId ?? null,
            assetsDto[0] ?? [],
        ),
        operationId: op?.publicId ?? null,
        operationStatus: op?.status ?? null,
    };
}

async function assertBaseVersionFresh(
    tx: DatabaseTransaction,
    project: ProjectRow,
    expectedCurrentVersionId: string | null | undefined,
) {
    if (expectedCurrentVersionId === undefined) {
        return;
    }
    const currentVerPubId = project.currentVersionId
        ? ((
              await tx
                  .select({ publicId: projectVersions.publicId })
                  .from(projectVersions)
                  .where(eq(projectVersions.id, project.currentVersionId))
                  .limit(1)
          )[0]?.publicId ?? null)
        : null;
    if (currentVerPubId !== expectedCurrentVersionId) {
        throw new AppError({
            statusCode: 409,
            code: "BASE_VERSION_STALE",
            message: "Project current version changed",
        });
    }
}

async function insertUserMessage(
    tx: DatabaseTransaction,
    project: ProjectRow,
    conversation: ConversationRow,
    body: CreateMessageRequest,
    now: Date,
) {
    const [updatedConv] = await tx
        .update(conversations)
        .set({
            nextMessageSequence: sql`${conversations.nextMessageSequence} + 1`,
            lastMessageAt: now,
            updatedAt: now,
        })
        .where(eq(conversations.id, conversation.id))
        .returning({ nextSeq: conversations.nextMessageSequence });
    const [message] = await tx
        .insert(messages)
        .values({
            publicId: nanoid(21),
            projectId: project.id,
            conversationId: conversation.id,
            sequence: updatedConv!.nextSeq - 1n,
            role: "user",
            type: "chat",
            status: "completed",
            content: body.content,
            clientMessageId: body.clientMessageId,
            metadata: {
                ...(body.visualEditRef ? { visualEditRef: body.visualEditRef } : {}),
                ...(body.approvedPlanArtifactId
                    ? { approvedPlanArtifactId: body.approvedPlanArtifactId }
                    : {}),
                ...(body.approvedDesignArtifactId
                    ? { approvedDesignArtifactId: body.approvedDesignArtifactId }
                    : {}),
                ...(body.parentDesignArtifactId
                    ? { parentDesignArtifactId: body.parentDesignArtifactId }
                    : {}),
            },
        })
        .returning();
    return message!;
}

function assertConversationActive(conversation: ConversationRow) {
    if (conversation.status !== "active") {
        throw new AppError({
            statusCode: 409,
            code: "PROJECT_WRITE_LOCKED",
            message: "Conversation is archived",
        });
    }
}

export async function createFollowUpMessage(
    db: DatabaseExecutor,
    input: {
        workspaceId: bigint;
        userId: bigint;
        projectPublicId: string;
        conversationPublicId: string;
        body: CreateMessageRequest;
    },
) {
    const now = new Date();
    return db.transaction(async (tx) => {
        const project = await lockActiveProject(tx, input.workspaceId, input.projectPublicId);
        const conversation = await getConversationRow(tx, project.id, input.conversationPublicId);
        assertConversationActive(conversation);
        const duplicate = await findDuplicateMessage(tx, conversation, input.body.clientMessageId);
        if (duplicate) return duplicate;
        await assertBaseVersionFresh(tx, project, input.body.expectedCurrentVersionId);
        await assertNoActiveWriter(tx, project.id, input.body.mode);
        const baseVersionId = await resolveBaseVersionId(tx, project, input.body.baseVersionId);
        const designBindings = await resolveDesignArtifactBindings(
            tx,
            project,
            conversation,
            input.body,
            baseVersionId,
        );
        const message = await insertUserMessage(tx, project, conversation, input.body, now);
        await scheduleConversationSummary(tx, conversation, project.publicId, message.sequence);
        const assetDtos = await bindMessageAssets(
            tx,
            input.workspaceId,
            project.id,
            message.id,
            input.body.assets,
        );
        const op = await insertFollowUpOperation(
            tx,
            project,
            conversation,
            message,
            input.userId,
            input.body,
            baseVersionId,
            designBindings,
        );
        await enqueueFollowUpOperation(tx, project, op);
        await tx
            .update(projects)
            .set({ lastActivityAt: now, updatedAt: now })
            .where(eq(projects.id, project.id));
        return {
            message: toMessageDto(message, conversation.publicId, op.publicId, assetDtos),
            operationId: op.publicId,
            operationStatus: op.status,
        };
    });
}
