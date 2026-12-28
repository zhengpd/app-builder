import { and, desc, eq, inArray, lt } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { DatabaseExecutor, DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    assets,
    conversations,
    messageAssets,
    messages,
    projectOperations,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { AppError } from "../errors.js";

export type ConversationRow = typeof conversations.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;

export async function lockActiveProject(
    tx: DatabaseTransaction,
    workspaceId: bigint,
    publicId: string,
) {
    const [project] = await tx
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, publicId), eq(projects.workspaceId, workspaceId)))
        .for("update");
    if (!project || project.status !== "active") {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    return project;
}

export async function getConversationRow(
    db: DatabaseExecutor,
    projectId: bigint,
    conversationPublicId: string,
): Promise<ConversationRow> {
    const [row] = await db
        .select()
        .from(conversations)
        .where(
            and(
                eq(conversations.projectId, projectId),
                eq(conversations.publicId, conversationPublicId),
            ),
        )
        .limit(1);
    if (!row) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Conversation not found",
        });
    }
    return row;
}

function toConversationDto(row: ConversationRow) {
    return {
        id: row.publicId,
        title: row.title,
        status: row.status as "active" | "archived",
        lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
    };
}

export async function listConversations(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
) {
    const [project] = await db
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const rows = await db
        .select()
        .from(conversations)
        .where(eq(conversations.projectId, project.id))
        .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
        .limit(100);
    return rows.map(toConversationDto);
}

export async function createConversation(
    db: DatabaseExecutor,
    workspaceId: bigint,
    userId: bigint,
    projectPublicId: string,
    title?: string,
) {
    return db.transaction(async (tx) => {
        const project = await lockActiveProject(tx, workspaceId, projectPublicId);
        const [row] = await tx
            .insert(conversations)
            .values({
                publicId: nanoid(21),
                projectId: project.id,
                createdByUserId: userId,
                title: title ?? "New conversation",
            })
            .returning();
        return toConversationDto(row!);
    });
}

export async function patchConversation(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    conversationPublicId: string,
    patch: { title?: string; status?: "active" | "archived" },
) {
    return db.transaction(async (tx) => {
        const project = await lockActiveProject(tx, workspaceId, projectPublicId);
        const row = await getConversationRow(tx, project.id, conversationPublicId);
        const [updated] = await tx
            .update(conversations)
            .set({
                ...(patch.title !== undefined ? { title: patch.title } : {}),
                ...(patch.status !== undefined ? { status: patch.status } : {}),
                updatedAt: new Date(),
            })
            .where(eq(conversations.id, row.id))
            .returning();
        return toConversationDto(updated!);
    });
}

export interface AssetDto {
    assetId: string;
    usageKind: string;
    filename: string;
    mimeType: string;
}

export async function attachAssets(db: DatabaseExecutor, rows: readonly MessageRow[]) {
    if (rows.length === 0) {
        return [];
    }
    const links = await db
        .select({
            messageId: messageAssets.messageId,
            assetPublicId: assets.publicId,
            usageKind: messageAssets.usageKind,
            filename: assets.originalFilename,
            mimeType: assets.mimeType,
            sortOrder: messageAssets.sortOrder,
        })
        .from(messageAssets)
        .innerJoin(assets, eq(assets.id, messageAssets.assetId))
        .where(
            inArray(
                messageAssets.messageId,
                rows.map((r) => r.id),
            ),
        );
    const byMessage = new Map<bigint, AssetDto[]>();
    for (const link of links.sort((a, b) => a.sortOrder - b.sortOrder)) {
        const list = byMessage.get(link.messageId) ?? [];
        list.push({
            assetId: link.assetPublicId,
            usageKind: link.usageKind,
            filename: link.filename,
            mimeType: link.mimeType,
        });
        byMessage.set(link.messageId, list);
    }
    return rows.map((row) => byMessage.get(row.id) ?? []);
}

export function toMessageDto(
    row: MessageRow,
    conversationPublicId: string,
    operationPublicId: string | null,
    assetDtos: readonly AssetDto[],
) {
    return {
        id: row.publicId,
        conversationId: conversationPublicId,
        sequence: Number(row.sequence),
        role: row.role as "user" | "assistant" | "system",
        type: row.type as
            | "chat"
            | "plan_card"
            | "design_card"
            | "video_card"
            | "delivery_result"
            | "error_notice"
            | "instruction_followup",
        status: row.status as "pending" | "streaming" | "completed" | "failed" | "cancelled",
        content: row.content,
        clientMessageId: row.clientMessageId,
        operationId: operationPublicId,
        metadata: (row.metadata ?? {}) as Record<string, unknown>,
        createdAt: row.createdAt.toISOString(),
        assets: assetDtos.map((a) => ({
            assetId: a.assetId,
            usageKind: a.usageKind as "style_reference" | "web_asset" | "issue_screenshot",
            filename: a.filename,
            mimeType: a.mimeType,
        })),
    };
}

async function resolveCursorSequence(
    db: DatabaseExecutor,
    conversationId: bigint,
    cursor: string | undefined,
): Promise<bigint | undefined> {
    if (!cursor) {
        return undefined;
    }
    const [cursorRow] = await db
        .select()
        .from(messages)
        .where(and(eq(messages.conversationId, conversationId), eq(messages.publicId, cursor)))
        .limit(1);
    return cursorRow?.sequence;
}

export async function listMessages(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    conversationPublicId: string,
    query: { cursor?: string; limit?: number },
) {
    const [project] = await db
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const conversation = await getConversationRow(db, project.id, conversationPublicId);
    const limit = Math.min(query.limit ?? 50, 200);
    const beforeSequence = await resolveCursorSequence(db, conversation.id, query.cursor);
    const rows = await db
        .select({ message: messages, operationPublicId: projectOperations.publicId })
        .from(messages)
        .leftJoin(projectOperations, eq(projectOperations.id, messages.operationId))
        .where(
            and(
                eq(messages.conversationId, conversation.id),
                ...(beforeSequence !== undefined ? [lt(messages.sequence, beforeSequence)] : []),
            ),
        )
        .orderBy(desc(messages.sequence))
        .limit(limit + 1);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).reverse();
    const assetLists = await attachAssets(
        db,
        page.map((r) => r.message),
    );
    const items = page.map((r, index) =>
        toMessageDto(r.message, conversation.publicId, r.operationPublicId, assetLists[index]!),
    );
    return { items, nextCursor: hasMore ? (page[0]?.message.publicId ?? null) : null };
}
