import type { ApiErrorCode } from "@app-builder/contracts";
import type { TranslationBundle } from "../i18n/index.js";
import { ApiClientError } from "./api-client.js";

/** Localize an API error via the frozen 23-code errors namespace. */
export function errorMessage(error: unknown, t: TranslationBundle): string {
    if (error instanceof ApiClientError) {
        const mapped = t.errors[error.code as keyof typeof t.errors];
        if (typeof mapped === "string") {
            return mapped;
        }
        return error.message;
    }
    if (error instanceof Error && error.message) {
        return error.message;
    }
    return t.errors.INTERNAL_ERROR;
}

export function errorCode(error: unknown): ApiErrorCode | null {
    return error instanceof ApiClientError ? error.code : null;
}

/** Codes that should route the user to recovery instead of a generic toast. */
export function isSessionError(error: unknown): boolean {
    const code = errorCode(error);
    return code === "UNAUTHORIZED";
}

export function isRateLimited(error: unknown): error is ApiClientError {
    return error instanceof ApiClientError && error.code === "RATE_LIMIT_EXCEEDED";
}

export function retryDelayMs(error: unknown, fallbackMs = 3000): number {
    if (error instanceof ApiClientError && error.retryAfterMs !== undefined) {
        return error.retryAfterMs;
    }
    return fallbackMs;
}
