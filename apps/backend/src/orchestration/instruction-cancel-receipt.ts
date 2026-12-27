import { nanoid } from "nanoid";
import { eq, sql } from "drizzle-orm";
import { appendOperationEvent } from "../domains/operations/operation-service.js";
import type { DatabaseTransaction } from "../infrastructure/db/tx.js";
import {
    conversations,
    messages,
    projectOperations,
    projects,
} from "../infrastructure/db/schema/index.js";

const SINGLE_TEXT = "该补充指令已随任务结束取消，未并入执行范围。";

export async function appendCancelledInstructionReceipts(
    tx: DatabaseTransaction,
    cancelled: readonly { conversationId: bigint; projectId: bigint }[],
    operationId: bigint,
    now: Date,
): Promise<void> {
    if (!cancelled.length) return;
    const [meta] = await tx
        .select({
            opPublicId: projectOperations.publicId,
            projectPublicId: projects.publicId,
        })
        .from(projectOperations)
        .innerJoin(projects, eq(projects.id, projectOperations.projectId))
        .where(eq(projectOperations.id, operationId));
    if (!meta) return;
    const entries =
        cancelled.length <= 5
            ? cancelled.map((row) => ({ row, content: SINGLE_TEXT }))
            : [
                  {
                      row: cancelled[0]!,
                      content: `共 ${cancelled.length} 条补充指令已随任务结束取消，未并入执行范围。`,
                  },
              ];
    for (const entry of entries) {
        await appendOneCancelledReceipt(tx, {
            row: entry.row,
            content: entry.content,
            meta,
            operationId,
            now,
        });
    }
}

interface ReceiptArgs {
    readonly row: { conversationId: bigint; projectId: bigint };
    readonly content: string;
    readonly meta: { opPublicId: string; projectPublicId: string };
    readonly operationId: bigint;
    readonly now: Date;
}

async function appendOneCancelledReceipt(
    tx: DatabaseTransaction,
    { row, content, meta, operationId, now }: ReceiptArgs,
) {
    const [conv] = await tx
        .update(conversations)
        .set({
            nextMessageSequence: sql`${conversations.nextMessageSequence} + 1`,
            lastMessageAt: now,
            updatedAt: now,
        })
        .where(eq(conversations.id, row.conversationId))
        .returning({ publicId: conversations.publicId, next: conversations.nextMessageSequence });
    if (!conv) return;
    const sequence = conv.next - 1n;
    const messagePublicId = nanoid(21);
    await tx.insert(messages).values({
        publicId: messagePublicId,
        projectId: row.projectId,
        conversationId: row.conversationId,
        sequence,
        role: "assistant",
        type: "chat",
        status: "completed",
        content,
        metadata: { kind: "instruction_status_receipt" },
        operationId,
    });
    await appendOperationEvent(tx, {
        projectId: row.projectId,
        projectPublicId: meta.projectPublicId,
        operationId,
        operationPublicId: meta.opPublicId,
        eventType: "message.completed",
        visibility: "user",
        payload: {
            conversationId: conv.publicId,
            messageId: messagePublicId,
            role: "assistant",
            messageType: "chat",
            sequence: Number(sequence),
            content,
            status: "completed",
            metadata: { kind: "instruction_status_receipt" },
        },
    });
}
