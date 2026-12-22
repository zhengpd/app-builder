import { z } from "zod";
import {
    assetUsageKindSchema,
    localeSchema,
    operationKindSchema,
    operationPhaseSchema,
    operationStatusSchema,
    projectStatusSchema,
    projectViewSchema,
    submitModeSchema,
} from "./enums.js";

export const sessionInfoSchema = z.object({
    user: z.object({
        id: z.string().min(1),
        kind: z.enum(["anonymous", "registered"]),
        locale: localeSchema,
    }),
    workspace: z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        hasRecoveryCode: z.boolean(),
    }),
});

export const updatePreferencesRequestSchema = z.object({
    locale: localeSchema,
});

export const recoveryCodeIssueResponseSchema = z.object({
    recoveryCode: z.string().min(1),
    issuedAt: z.string().datetime(),
});

export const recoveryInitiateRequestSchema = z.object({
    recoveryCode: z.string().min(8).max(128),
});

export const recoveryInitiateResponseSchema = z.object({
    attemptId: z.string().min(1),
    pendingNewCode: z.string().min(1),
    expiresAt: z.string().datetime(),
});

export const recoveryConfirmRequestSchema = z.object({
    attemptId: z.string().min(1),
});

export const recoveryConfirmResponseSchema = z.object({
    workspaceId: z.string().min(1),
    locale: localeSchema,
    confirmedAt: z.string().datetime(),
});

export const recoveryAbortRequestSchema = z.object({
    attemptId: z.string().min(1),
});

export const messageAssetInputSchema = z.object({
    assetId: z.string().min(1),
    usageKind: assetUsageKindSchema,
    selectionMeta: z.record(z.unknown()).optional(),
});

export const submitProjectRequestSchema = z.object({
    prompt: z.string().trim().min(1).max(20000),
    mode: submitModeSchema.default("build"),
    assets: z.array(messageAssetInputSchema).max(12).default([]),
    locale: localeSchema.optional(),
});

export const projectSummarySchema = z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    status: projectStatusSchema,
    archivedAt: z.string().datetime().nullable(),
    deletedAt: z.string().datetime().nullable(),
    purgeAfter: z.string().datetime().nullable(),
    thumbnailUrl: z.string().nullable(),
    currentVersionNumber: z.number().int().positive().nullable(),
    hasActiveShare: z.boolean(),
    activeOperation: z
        .object({
            id: z.string().min(1),
            kind: operationKindSchema,
            status: operationStatusSchema,
            phase: operationPhaseSchema.nullable(),
        })
        .nullable(),
    lastActivityAt: z.string().datetime(),
});

export const listProjectsQuerySchema = z.object({
    view: projectViewSchema.default("home"),
    q: z.string().trim().max(120).optional(),
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const patchProjectRequestSchema = z
    .object({
        name: z.string().trim().min(1).max(120).optional(),
        archived: z.boolean().optional(),
    })
    .refine((value) => value.name !== undefined || value.archived !== undefined, {
        message: "At least one of name or archived must be provided",
    });

export const appAdminStateSchema = z.object({
    authEnabled: z.boolean(),
    hasAdmin: z.boolean(),
    lastResetAt: z.string().datetime().nullable().optional(),
});
