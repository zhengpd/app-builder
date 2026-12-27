import { sql } from "drizzle-orm";
import {
    conversationSummaries,
    messages,
    operationInstructions,
} from "../infrastructure/db/schema/index.js";

// Follow-ups remain visible in chat, but only an applied instruction is executable input.
export function isEffectiveMessage() {
    return sql`(${messages.type} <> 'instruction_followup' or exists (
        select 1 from ${operationInstructions} i
        where i.operation_id = ${messages.operationId}
          and i.message_id = ${messages.id} and i.status = 'merged'
    ))`;
}

// A summary made before a covered instruction settled may contain unapproved text
// or skip an instruction that was subsequently merged. Rebuild from eligible rows.
export function isEffectiveSummary() {
    return sql`not exists (
        select 1 from ${operationInstructions} i
        join ${messages} m on m.id = i.message_id
        where i.conversation_id = ${conversationSummaries.conversationId}
          and m.sequence <= ${conversationSummaries.coveredThroughMessageSeq}
          and (i.status in ('pending', 'evaluating', 'awaiting_confirmation')
               or i.updated_at >= ${conversationSummaries.createdAt})
    )`;
}

// Don't advance the summary cursor past unresolved input while the worker is deciding.
export function beforeUnresolvedInput() {
    return sql`not exists (
        select 1 from ${operationInstructions} i
        join ${messages} m on m.id = i.message_id
        where i.conversation_id = ${messages.conversationId}
          and i.status in ('pending', 'evaluating', 'awaiting_confirmation')
          and m.sequence <= ${messages.sequence}
    )`;
}

export function buildEffectiveMessage(initialText: string, steerTexts: readonly string[]): string {
    return [initialText.trim(), ...steerTexts.map((text) => text.trim()).filter(Boolean)]
        .filter(Boolean)
        .join("\n");
}
