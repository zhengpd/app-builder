import { z } from "zod";
import {
    agentRoleSchema,
    agentTaskStatusSchema,
    blockingScopeSchema,
    buildStatusSchema,
    instructionStatusSchema,
    interactionKindSchema,
    interactionStatusSchema,
    interruptionReasonSchema,
    mediaJobStatusSchema,
    messageRoleSchema,
    messageStatusSchema,
    messageTypeSchema,
    operationKindSchema,
    operationPhaseSchema,
    operationStatusSchema,
    previewStatusSchema,
    scopeDecisionSchema,
    verificationExecutionStatusSchema,
    verificationVerdictSchema,
} from "./enums.js";

const baseEventFields = {
    protocolVersion: z.literal(1).default(1),
    eventCursor: z.string().min(1).optional(),
    timestamp: z.string().datetime(),
};

export const sseEventSchema = z.discriminatedUnion("type", [
    z.object({
        ...baseEventFields,
        type: z.literal("operation.status_changed"),
        operationId: z.string().min(1),
        kind: operationKindSchema,
        status: operationStatusSchema,
        phase: operationPhaseSchema.nullable(),
        errorCode: z.string().nullable().optional(),
        finishedAt: z.string().datetime().nullable().optional(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("operation.phase_changed"),
        operationId: z.string().min(1),
        phase: operationPhaseSchema,
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("task.updated"),
        operationId: z.string().min(1),
        taskId: z.string().min(1),
        role: agentRoleSchema,
        status: agentTaskStatusSchema,
        title: z.string().optional(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("step.started"),
        operationId: z.string().min(1),
        taskId: z.string().min(1),
        role: agentRoleSchema,
        stepId: z.string().min(1),
        title: z.string().min(1),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("step.completed"),
        operationId: z.string().min(1),
        taskId: z.string().min(1),
        role: agentRoleSchema,
        stepId: z.string().min(1),
        status: z.enum(["succeeded", "failed", "cancelled"]),
        summary: z.string().nullable().optional(),
        artifactId: z.string().nullable().optional(),
        durationMs: z.number().int().nonnegative().nullable().optional(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("execution.interrupted"),
        operationId: z.string().min(1),
        taskId: z.string().min(1),
        role: agentRoleSchema,
        reason: interruptionReasonSchema,
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("message.created"),
        conversationId: z.string().min(1),
        messageId: z.string().min(1),
        clientMessageId: z.string().nullable().optional(),
        role: messageRoleSchema,
        messageType: messageTypeSchema,
        sequence: z.number().int().positive(),
        content: z.string(),
        status: messageStatusSchema,
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("message.delta"),
        conversationId: z.string().min(1),
        messageId: z.string().min(1),
        deltaText: z.string(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("message.completed"),
        conversationId: z.string().min(1),
        messageId: z.string().min(1),
        clientMessageId: z.string().nullable().optional(),
        role: messageRoleSchema,
        messageType: messageTypeSchema,
        sequence: z.number().int().positive(),
        content: z.string(),
        status: messageStatusSchema,
        metadata: z.record(z.unknown()).optional(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("instruction.appended"),
        operationId: z.string().min(1),
        instructionId: z.string().min(1),
        status: instructionStatusSchema,
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("instruction.resolved"),
        operationId: z.string().min(1),
        instructionId: z.string().min(1),
        status: instructionStatusSchema,
        scopeDecision: scopeDecisionSchema.nullable().optional(),
        inputRevision: z.number().int().positive().optional(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("interaction.requested"),
        operationId: z.string().min(1),
        interactionId: z.string().min(1),
        kind: interactionKindSchema,
        blockingScope: blockingScopeSchema,
        status: interactionStatusSchema,
        promptPayload: z.record(z.unknown()),
        expiresAt: z.string().datetime().nullable().optional(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("interaction.resolved"),
        operationId: z.string().min(1),
        interactionId: z.string().min(1),
        status: interactionStatusSchema,
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("interaction.expired"),
        operationId: z.string().min(1),
        interactionId: z.string().min(1),
        status: z.literal("expired"),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("interaction.superseded"),
        operationId: z.string().min(1),
        interactionId: z.string().min(1),
        status: z.literal("superseded"),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("artifact.created"),
        operationId: z.string().min(1),
        artifactId: z.string().min(1),
        kind: z.string().min(1),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("build.status_changed"),
        operationId: z.string().min(1),
        candidateId: z.string().min(1),
        buildId: z.string().min(1),
        status: buildStatusSchema,
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("verification.status_changed"),
        operationId: z.string().min(1),
        candidateId: z.string().min(1),
        verificationRunId: z.string().min(1),
        status: verificationExecutionStatusSchema,
        verdict: verificationVerdictSchema,
        summary: z.string().optional(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("version.committed"),
        versionId: z.string().min(1),
        versionNumber: z.number().int().positive(),
        runtimeGeneration: z.number().int().positive(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("preview.status_changed"),
        previewId: z.string().min(1),
        status: previewStatusSchema,
        runtimeGeneration: z.number().int().positive(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("share.updated"),
        active: z.boolean(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("media_job.updated"),
        jobId: z.string().min(1),
        conversationId: z.string().min(1),
        messageId: z.string().min(1),
        status: mediaJobStatusSchema,
        revision: z.number().int().positive(),
        assetId: z.string().min(1).nullable().optional(),
        posterAssetId: z.string().min(1).nullable().optional(),
        sizeBytes: z.number().int().nonnegative().nullable().optional(),
        softSizeWarning: z.boolean().optional(),
        errorCode: z.string().nullable().optional(),
        errorMessage: z.string().nullable().optional(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("stream.heartbeat"),
        serverTime: z.string().datetime(),
    }),
    z.object({
        ...baseEventFields,
        type: z.literal("stream.snapshot_required"),
        reason: z.string().min(1),
    }),
]);

export type SseEvent = z.infer<typeof sseEventSchema>;

export function formatEventCursor(operationPublicId: string, sequence: bigint | number): string {
    return `${operationPublicId}:${sequence.toString()}`;
}

export function parseEventCursor(
    cursor: string,
): { operationPublicId: string; sequence: bigint } | null {
    const idx = cursor.lastIndexOf(":");
    if (idx <= 0 || idx === cursor.length - 1) {
        return null;
    }
    const operationPublicId = cursor.slice(0, idx);
    const rawSeq = cursor.slice(idx + 1);
    if (!/^[1-9][0-9]*$/.test(rawSeq)) {
        return null;
    }
    return { operationPublicId, sequence: BigInt(rawSeq) };
}
