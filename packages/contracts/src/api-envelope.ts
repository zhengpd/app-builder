import { z } from "zod";
import { apiErrorCodeSchema, type ApiErrorCode } from "./error-codes.js";

export const apiMetaSchema = z.object({
    nextCursor: z.string().nullable().optional(),
    hasMore: z.boolean().optional(),
    eventCursor: z.string().nullable().optional(),
});

export type ApiMeta = z.infer<typeof apiMetaSchema>;

export function createSuccessEnvelopeSchema<T extends z.ZodTypeAny>(dataSchema: T) {
    return z.object({
        data: dataSchema,
        meta: apiMetaSchema.optional(),
    });
}

export const apiErrorEnvelopeSchema = z.object({
    error: z.object({
        code: apiErrorCodeSchema,
        message: z.string().min(1),
        details: z.record(z.unknown()).optional(),
        retryable: z.boolean(),
        retryAfterMs: z.number().int().nonnegative().optional(),
        traceId: z.string().min(1),
    }),
});

export type ApiErrorEnvelope = z.infer<typeof apiErrorEnvelopeSchema>;

export function createErrorEnvelope(input: {
    code: ApiErrorCode;
    message: string;
    traceId: string;
    retryable?: boolean;
    retryAfterMs?: number;
    details?: Record<string, unknown>;
}): ApiErrorEnvelope {
    return {
        error: {
            code: input.code,
            message: input.message,
            retryable: input.retryable ?? false,
            traceId: input.traceId,
            ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
            ...(input.details !== undefined ? { details: input.details } : {}),
        },
    };
}
