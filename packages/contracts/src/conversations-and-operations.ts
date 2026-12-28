import { z } from "zod";
import {
    agentRoleSchema,
    blockingScopeSchema,
    instructionDeliveryModeSchema,
    instructionStatusSchema,
    interactionKindSchema,
    interactionStatusSchema,
    messageRoleSchema,
    messageStatusSchema,
    messageTypeSchema,
    operationKindSchema,
    operationPhaseSchema,
    operationStatusSchema,
    scopeDecisionSchema,
    submitModeSchema,
    toolCallStatusSchema,
} from "./enums.js";
import { messageAssetInputSchema } from "./session-and-projects.js";

export const visualEditRefSchema = z.object({
    sourceFile: z.string().min(1),
    sourceLine: z.number().int().positive(),
    sourceColumn: z.number().int().nonnegative().optional(),
    elementTag: z.string().min(1),
    elementTextPreview: z.string().max(240).optional(),
    versionId: z.string().min(1),
});

export const createMessageRequestSchema = z
    .object({
        content: z.string().trim().min(1).max(20000),
        mode: submitModeSchema.default("build"),
        clientMessageId: z.string().min(1).max(128),
        assets: z.array(messageAssetInputSchema).max(12).default([]),
        baseVersionId: z.string().min(1).optional(),
        expectedCurrentVersionId: z.string().min(1).nullable().optional(),
        approvedPlanArtifactId: z.string().min(1).optional(),
        approvedDesignArtifactId: z.string().min(1).optional(),
        parentDesignArtifactId: z.string().min(1).optional(),
        visualEditRef: visualEditRefSchema.optional(),
    })
    .refine(
        (value) => !(value.approvedDesignArtifactId && value.parentDesignArtifactId),
        "approvedDesignArtifactId and parentDesignArtifactId cannot both be set",
    );

export const designCardMetadataSchema = z.object({
    designArtifactId: z.string().min(1),
    revision: z.number().int().positive(),
    assetId: z.string().min(1),
    baseVersionId: z.string().min(1).nullable(),
    summary: z.string().min(1),
    designTokensPreview: z.record(z.string()).default({}),
    promptDigest: z.string().min(1),
    parentDesignArtifactId: z.string().min(1).nullable().optional(),
});
export type DesignCardMetadata = z.infer<typeof designCardMetadataSchema>;

export const messageDtoSchema = z.object({
    id: z.string().min(1),
    conversationId: z.string().min(1),
    sequence: z.number().int().positive(),
    role: messageRoleSchema,
    type: messageTypeSchema,
    status: messageStatusSchema,
    content: z.string(),
    clientMessageId: z.string().nullable(),
    operationId: z.string().nullable(),
    metadata: z.record(z.unknown()),
    createdAt: z.string().datetime(),
});

export const retryOperationRequestSchema = z.object({
    baseVersionId: z.string().min(1).nullable().optional(),
    expectedCurrentVersionId: z.string().min(1).nullable().optional(),
});

export const appendInstructionRequestSchema = z.object({
    content: z.string().trim().min(1).max(10000),
    clientSubmitId: z.string().min(1).max(128),
    deliveryMode: instructionDeliveryModeSchema.default("steer"),
    resumeIfPaused: z.boolean().default(false),
    assets: z.array(messageAssetInputSchema).max(6).default([]),
    visualEditRef: visualEditRefSchema.optional(),
});

export const instructionDtoSchema = z.object({
    id: z.string().min(1),
    operationId: z.string().min(1),
    deliveryMode: instructionDeliveryModeSchema,
    status: instructionStatusSchema,
    scopeDecision: scopeDecisionSchema.nullable(),
    appliedInputRevision: z.number().int().positive().nullable(),
    createdAt: z.string().datetime(),
});

export const respondInteractionRequestSchema = z.object({
    decision: z.enum(["approve", "reject", "answer"]),
    payload: z.record(z.unknown()).default({}),
});

export const interactionDtoSchema = z.object({
    id: z.string().min(1),
    operationId: z.string().min(1),
    kind: interactionKindSchema,
    blockingScope: blockingScopeSchema,
    status: interactionStatusSchema,
    promptPayload: z.record(z.unknown()),
    expiresAt: z.string().datetime().nullable(),
    resolvedAt: z.string().datetime().nullable(),
});

export const toolCallSummarySchema = z.object({
    id: z.string().min(1),
    toolName: z.string().min(1),
    status: toolCallStatusSchema,
    summary: z.string(),
    durationMs: z.number().int().nonnegative().nullable(),
    errorCode: z.string().nullable(),
});

export const operationStepsResponseSchema = z.object({
    operationId: z.string().min(1),
    detailPurged: z.boolean(),
    steps: z.array(
        z.object({
            id: z.string().min(1),
            taskId: z.string().min(1),
            role: agentRoleSchema,
            sequence: z.number().int().positive(),
            title: z.string(),
            summary: z.string().nullable(),
            status: z.enum(["running", "succeeded", "failed", "cancelled"]),
            durationMs: z.number().int().nonnegative().nullable(),
            toolCalls: z.array(toolCallSummarySchema),
        }),
    ),
});

export const operationSummarySchema = z.object({
    id: z.string().min(1),
    kind: operationKindSchema,
    status: operationStatusSchema,
    phase: operationPhaseSchema.nullable(),
    inputRevision: z.number().int().positive(),
    errorCode: z.string().nullable(),
    startedAt: z.string().datetime().nullable(),
    finishedAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
});
