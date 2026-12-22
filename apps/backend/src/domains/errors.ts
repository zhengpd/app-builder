import type { ApiErrorCode } from "@app-builder/contracts";

export class AppError extends Error {
    readonly statusCode: number;
    readonly code: ApiErrorCode;
    readonly retryable: boolean;
    readonly retryAfterMs?: number;
    readonly details?: Record<string, unknown>;

    constructor(options: {
        statusCode: number;
        code: ApiErrorCode;
        message: string;
        retryable?: boolean;
        retryAfterMs?: number;
        details?: Record<string, unknown>;
    }) {
        super(options.message);
        this.name = "AppError";
        this.statusCode = options.statusCode;
        this.code = options.code;
        this.retryable = options.retryable ?? false;
        this.retryAfterMs = options.retryAfterMs;
        this.details = options.details;
    }
}
