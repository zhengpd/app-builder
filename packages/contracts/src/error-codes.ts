import { z } from "zod";

export const apiErrorCodes = [
    "VALIDATION_ERROR",
    "UNAUTHORIZED",
    "FORBIDDEN",
    "NOT_FOUND",
    "IDEMPOTENCY_CONFLICT",
    "PROJECT_WRITE_LOCKED",
    "BASE_VERSION_STALE",
    "PREVIEW_VERSION_STALE",
    "INTERACTION_EXPIRED",
    "INTERACTION_ALREADY_RESOLVED",
    "REMIX_ASSETS_UNAUTHORIZED",
    "MIGRATION_INCOMPATIBLE",
    "SHARE_REVOKED_OR_EXPIRED",
    "MODEL_CAPABILITY_MISSING_VISION",
    "RATE_LIMIT_EXCEEDED",
    "BUDGET_EXCEEDED",
    "VIDEO_GENERATION_UNCONFIGURED",
    "VIDEO_GENERATION_QUOTA_EXCEEDED",
    "INSUFFICIENT_DISK_SPACE",
    "INTERNAL_ERROR",
] as const;

export const operationErrorCodes = [
    "LOOP_DETECTED",
    "CONSECUTIVE_TOOL_ERRORS",
    "REPAIR_STALLED",
    "REPAIR_BUDGET_EXHAUSTED",
    "PLATFORM_INSTRUMENTATION_FAILED",
    "STREAM_INTERRUPTED",
    "IMAGE_GENERATION_UNCONFIGURED",
    "IMAGE_GENERATION_FAILED",
    "VIDEO_GENERATION_FAILED",
    "VIDEO_RESULT_SAFETY_LIMIT_EXCEEDED",
] as const;

export const allErrorCodes = [...apiErrorCodes, ...operationErrorCodes] as const;

export const apiErrorCodeSchema = z.enum(apiErrorCodes);
export const operationErrorCodeSchema = z.enum(operationErrorCodes);
export const allErrorCodeSchema = z.enum(allErrorCodes);

export type ApiErrorCode = z.infer<typeof apiErrorCodeSchema>;
export type OperationErrorCode = z.infer<typeof operationErrorCodeSchema>;
export type AllErrorCode = z.infer<typeof allErrorCodeSchema>;
