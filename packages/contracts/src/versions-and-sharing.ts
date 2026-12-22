import { z } from "zod";
import {
    previewKindSchema,
    previewStatusSchema,
    shareExpiryPresetSchema,
    verificationExecutionStatusSchema,
    verificationVerdictSchema,
} from "./enums.js";

export const createRestoreRequestSchema = z.object({
    sourceVersionId: z.string().min(1),
    expectedCurrentVersionId: z.string().min(1).nullable(),
});

export const createPreviewSessionRequestSchema = z.object({
    kind: previewKindSchema,
    versionId: z.string().min(1).optional(),
    candidateId: z.string().min(1).optional(),
});

export const previewSessionResponseSchema = z.object({
    previewId: z.string().min(1),
    kind: previewKindSchema,
    status: previewStatusSchema,
    originUrl: z.string().url(),
    exchangeUrl: z.string().url(),
    runtimeGeneration: z.number().int().positive(),
});

export const screenshotConfirmRequestSchema = z.object({
    contentBase64: z
        .string()
        .min(1)
        .max(13_981_016)
        .regex(/^[A-Za-z0-9+/]+={0,2}$/),
    confirmed: z.literal(true),
});

export const screenshotConfirmResponseSchema = z.object({
    assetId: z.string().min(1),
    interactionId: z.string().min(1),
});

export const appAdminBootstrapRequestSchema = z.object({
    email: z.string().email(),
    password: z.string().min(10).max(128),
});

export const appAdminResetRequestSchema = z.object({
    newPassword: z.string().min(10).max(128),
    confirmed: z.literal(true),
});

export const createShareRequestSchema = z.object({
    expiresIn: shareExpiryPresetSchema.default("7d"),
});

export const shareDetailResponseSchema = z.object({
    shareId: z.string().min(1),
    shareUrl: z.string().url(),
    expiresAt: z.string().datetime().nullable(),
    remixEnabledVersionId: z.string().nullable(),
    createdAt: z.string().datetime(),
});

export const updateAssetRedistributionRequestSchema = z.object({
    granted: z.boolean(),
});

export const createRemixGrantRequestSchema = z.object({
    versionId: z.string().min(1),
});

export const publicShareInfoSchema = z.object({
    title: z.string().min(1),
    currentVersionId: z.string().min(1),
    currentVersionNumber: z.number().int().positive(),
    remixAllowed: z.boolean(),
    expiresAt: z.string().datetime().nullable(),
});

export const publicDemoSessionRequestSchema = z.object({
    reenter: z.boolean().default(false),
});

export const publicRemixRequestSchema = z.object({
    expectedVersionId: z.string().min(1),
});

export const qualityReportSummarySchema = z.object({
    verificationRunId: z.string().min(1),
    executionStatus: verificationExecutionStatusSchema,
    verdict: verificationVerdictSchema,
    passedCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
    warningCount: z.number().int().nonnegative(),
});
