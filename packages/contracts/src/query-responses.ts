import { z } from "zod";
import {
    agentRoleSchema,
    assetUsageKindSchema,
    candidateStatusSchema,
    impactLevelSchema,
    memoryCategorySchema,
    memorySourceTypeSchema,
    memoryStatusSchema,
    previewKindSchema,
    previewStatusSchema,
    verificationExecutionStatusSchema,
    verificationVerdictSchema,
} from "./enums.js";
import {
    interactionDtoSchema,
    messageDtoSchema,
    operationSummarySchema,
} from "./conversations-and-operations.js";

export const conversationDtoSchema = z.object({
    id: z.string().min(1),
    title: z.string(),
    status: z.enum(["active", "archived"]),
    lastMessageAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
});

export const createConversationRequestSchema = z.object({
    title: z.string().trim().min(1).max(120).optional(),
});

export const patchConversationRequestSchema = z
    .object({
        title: z.string().trim().min(1).max(120).optional(),
        status: z.enum(["active", "archived"]).optional(),
    })
    .refine((v) => v.title !== undefined || v.status !== undefined, "Nothing to update");

export const messageAssetDtoSchema = z.object({
    assetId: z.string().min(1),
    usageKind: assetUsageKindSchema,
    filename: z.string(),
    mimeType: z.string(),
});

export const messageWithAssetsDtoSchema = messageDtoSchema.extend({
    assets: z.array(messageAssetDtoSchema),
});

export const createMessageResponseSchema = z.object({
    message: messageWithAssetsDtoSchema,
    operationId: z.string().min(1).nullable(),
    operationStatus: z.string().nullable(),
});

export const requirementDtoSchema = z.object({
    id: z.string().min(1),
    logicalKey: z.string().min(1),
    revision: z.number().int().positive(),
    title: z.string(),
    description: z.string(),
    status: z.string(),
    changeReason: z.string().nullable(),
    createdAt: z.string().datetime(),
});

export const acceptanceCriterionDtoSchema = z.object({
    id: z.string().min(1),
    logicalKey: z.string().min(1),
    revision: z.number().int().positive(),
    category: z.string(),
    severity: z.string(),
    description: z.string(),
    status: z.string(),
    createdAt: z.string().datetime(),
});

export const projectRequirementsResponseSchema = z.object({
    requirements: z.array(requirementDtoSchema),
    acceptanceCriteria: z.array(acceptanceCriterionDtoSchema),
});

export const projectMemoryDtoSchema = z.object({
    id: z.string().min(1),
    category: memoryCategorySchema,
    sourceType: memorySourceTypeSchema,
    content: z.string(),
    status: memoryStatusSchema,
    versionId: z.string().nullable(),
    versionNumber: z.number().int().positive().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
});

export const projectMemoriesResponseSchema = z.object({
    memories: z.array(projectMemoryDtoSchema),
    currentVersionId: z.string().nullable(),
});

export const patchProjectMemoryRequestSchema = z.object({
    status: z.literal("superseded"),
});

export const artifactSummaryDtoSchema = z.object({
    id: z.string().min(1),
    logicalKey: z.string().min(1),
    revision: z.number().int().positive(),
    kind: z.string().min(1),
    inputRevision: z.number().int().positive(),
    createdAt: z.string().datetime(),
});

export const artifactDetailDtoSchema = artifactSummaryDtoSchema.extend({
    content: z.record(z.unknown()).nullable(),
    storageKey: z.string().nullable(),
});

export const operationDetailResponseSchema = operationSummarySchema.extend({
    baseVersionId: z.string().nullable(),
    expectedCurrentVersionId: z.string().nullable(),
    retryOfOperationId: z.string().nullable(),
    detailPurged: z.boolean(),
    pendingInteractionIds: z.array(z.string()),
    interactions: z.array(interactionDtoSchema).optional(),
    conversationId: z.string().nullable().optional(),
    latestCandidateId: z.string().nullable(),
    latestCandidateTreeAvailable: z.boolean().optional(),
    eventCursor: z.string().nullable(),
});

export const versionSummaryDtoSchema = z.object({
    id: z.string().min(1),
    versionNumber: z.number().int().positive(),
    summary: z.string(),
    baseVersionId: z.string().nullable(),
    restoredFromVersionId: z.string().nullable(),
    isCurrent: z.boolean(),
    createdAt: z.string().datetime(),
});

export const gitTreeEntrySchema = z.object({
    path: z.string().min(1),
    sizeBytes: z.number().int().nonnegative().nullable(),
});

export const gitTreeResponseSchema = z.object({
    ref: z.string().min(1),
    entries: z.array(gitTreeEntrySchema),
});

export const sourceFileResponseSchema = z.object({
    path: z.string().min(1),
    content: z.string().nullable(),
    binaryOrTooLarge: z.boolean(),
    sizeBytes: z.number().int().nonnegative(),
});

export const diffFileEntrySchema = z.object({
    path: z.string().min(1),
    changeType: z.enum(["added", "modified", "deleted", "renamed"]),
    patch: z.string().nullable(),
});

export const versionDiffResponseSchema = z.object({
    fromRef: z.string().min(1),
    toRef: z.string().min(1),
    files: z.array(diffFileEntrySchema),
    addedCount: z.number().int().nonnegative(),
    modifiedCount: z.number().int().nonnegative(),
    deletedCount: z.number().int().nonnegative(),
});

export const qualityItemDtoSchema = z.object({
    criterionId: z.string().min(1),
    description: z.string(),
    severity: z.string(),
    outcome: z.enum(["passed", "failed", "not_executed", "inconclusive"]),
    summary: z.string(),
    evidenceRefs: z.array(z.string()),
    durationMs: z.number().int().nonnegative().nullable(),
});

export const qualityReportResponseSchema = z.object({
    candidateId: z.string().nullable(),
    verificationRunId: z.string().nullable(),
    executionStatus: verificationExecutionStatusSchema.nullable(),
    verdict: verificationVerdictSchema.nullable(),
    impactLevel: impactLevelSchema,
    requiresConfirmation: z.boolean(),
    candidateStatus: candidateStatusSchema.nullable(),
    items: z.array(qualityItemDtoSchema),
    passedCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
    notExecutedCount: z.number().int().nonnegative(),
    inconclusiveCount: z.number().int().nonnegative(),
});

export const remixAssetItemSchema = z.object({
    assetId: z.string().min(1),
    filename: z.string(),
    usageKind: assetUsageKindSchema,
    appPath: z.string().nullable(),
    isRequiredForRuntime: z.boolean(),
    redistributionGranted: z.boolean(),
});

export const remixAssetsResponseSchema = z.object({
    versionId: z.string().min(1),
    assets: z.array(remixAssetItemSchema),
    missingRequiredAssetIds: z.array(z.string()),
    remixEnabled: z.boolean(),
});

export const previewDetailResponseSchema = z.object({
    previewId: z.string().min(1),
    kind: previewKindSchema,
    status: previewStatusSchema,
    originUrl: z.string().url(),
    runtimeGeneration: z.number().int().positive(),
    versionId: z.string().nullable(),
    candidateId: z.string().nullable(),
    accessExpiresAt: z.string().datetime().nullable(),
    lastAccessedAt: z.string().datetime(),
});

export const appAdminActionResultSchema = z.object({
    authEnabled: z.boolean(),
    hasAdmin: z.boolean(),
    lastResetAt: z.string().datetime().nullable(),
    provisioning: z.enum(["applied", "recorded", "pending_runtime"]),
});

export const demoSessionResponseSchema = z.object({
    demoSessionId: z.string().min(1).optional(),
    reset: z.boolean().optional(),
    autoLoginSuppressed: z.boolean(),
    previewUrl: z.string().url().nullable().optional(),
});

export const projectWorkspaceSnapshotSchema = z.object({
    id: z.string().min(1),
    name: z.string(),
    status: z.string(),
    archivedAt: z.string().datetime().nullable(),
    deletedAt: z.string().datetime().nullable(),
    purgeAfter: z.string().datetime().nullable(),
    currentVersionId: z.string().nullable(),
    currentVersionNumber: z.number().int().positive().nullable(),
    thumbnailAssetId: z.string().nullable(),
    activeOperationId: z.string().nullable(),
    shareActive: z.boolean(),
    appAdmin: z.object({
        authEnabled: z.boolean(),
        hasAdmin: z.boolean(),
        lastResetAt: z.string().datetime().nullable().optional(),
    }),
});

export const operationStepsRequestQuerySchema = z.object({
    role: agentRoleSchema.optional(),
});

export type ConversationDto = z.infer<typeof conversationDtoSchema>;
export type MessageWithAssetsDto = z.infer<typeof messageWithAssetsDtoSchema>;
export type ProjectRequirementsResponse = z.infer<typeof projectRequirementsResponseSchema>;
export type ProjectMemoryDto = z.infer<typeof projectMemoryDtoSchema>;
export type ProjectMemoriesResponse = z.infer<typeof projectMemoriesResponseSchema>;
export type PatchProjectMemoryRequest = z.infer<typeof patchProjectMemoryRequestSchema>;
export type OperationDetailResponse = z.infer<typeof operationDetailResponseSchema>;
export type VersionSummaryDto = z.infer<typeof versionSummaryDtoSchema>;
export type GitTreeResponse = z.infer<typeof gitTreeResponseSchema>;
export type SourceFileResponse = z.infer<typeof sourceFileResponseSchema>;
export type VersionDiffResponse = z.infer<typeof versionDiffResponseSchema>;
export type QualityReportResponse = z.infer<typeof qualityReportResponseSchema>;
export type RemixAssetsResponse = z.infer<typeof remixAssetsResponseSchema>;
export type PreviewDetailResponse = z.infer<typeof previewDetailResponseSchema>;
export type ProjectWorkspaceSnapshot = z.infer<typeof projectWorkspaceSnapshotSchema>;
