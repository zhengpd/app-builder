import { nanoid } from "nanoid";
import { outboxEvents } from "../../infrastructure/db/schema/index.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";

export async function scheduleConversationSummary(
    tx: DatabaseTransaction,
    conversation: { id: bigint; publicId: string },
    projectPublicId: string,
    messageSequence: bigint,
): Promise<void> {
    if (messageSequence % 12n !== 0n) return;
    await tx.insert(outboxEvents).values({
        eventId: nanoid(24),
        aggregateType: "conversation",
        aggregateId: conversation.id,
        topic: "queue:background",
        eventType: "conversation.summarize",
        payload: { projectPublicId, conversationPublicId: conversation.publicId },
    });
}
