import type { FastifyReply, FastifyRequest } from "fastify";
import type { BackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import type { RateLimiter } from "../infrastructure/rate-limiter.js";
import type { ObjectStore } from "../infrastructure/storage/local-object-store.js";
import { AppError } from "../domains/errors.js";
import {
    resolveActiveSession,
    type AuthenticatedContext,
} from "../domains/identity/session-service.js";

export const SESSION_COOKIE = "ab_session";
export const RECOVERY_DEVICE_COOKIE = "ab_recovery_device";

export interface ApiDependencies {
    env: BackendEnv;
    db: AppDatabase;
    rateLimiter: RateLimiter;
    objectStore: ObjectStore;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
    if (!cookieHeader) {
        return {};
    }
    const result: Record<string, string> = {};
    for (const part of cookieHeader.split(";")) {
        const idx = part.indexOf("=");
        if (idx <= 0) {
            continue;
        }
        const key = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim();
        if (key) {
            result[key] = decodeURIComponent(val);
        }
    }
    return result;
}

export function appendSetCookie(
    reply: FastifyReply,
    name: string,
    value: string,
    options: { maxAgeSec: number; secure: boolean; path?: string },
): void {
    const parts = [
        `${name}=${encodeURIComponent(value)}`,
        `Path=${options.path ?? "/"}`,
        "HttpOnly",
        "SameSite=Lax",
        `Max-Age=${options.maxAgeSec}`,
    ];
    if (options.secure) {
        parts.push("Secure");
    }
    const existing = reply.getHeader("set-cookie");
    const next = parts.join("; ");
    if (!existing) {
        reply.header("set-cookie", [next]);
    } else if (Array.isArray(existing)) {
        reply.header("set-cookie", [...existing, next]);
    } else {
        reply.header("set-cookie", [String(existing), next]);
    }
}

export function assertCsrfOrigin(request: FastifyRequest, appOrigin: string): void {
    const fetchSite = request.headers["sec-fetch-site"];
    if (fetchSite === "cross-site") {
        throw new AppError({
            statusCode: 403,
            code: "FORBIDDEN",
            message: "Cross-site request blocked",
        });
    }
    const origin = request.headers.origin;
    if (origin && origin !== appOrigin) {
        throw new AppError({ statusCode: 403, code: "FORBIDDEN", message: "Origin mismatch" });
    }
}

export function requireIdempotencyKey(request: FastifyRequest): string {
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || key.trim().length === 0 || key.length > 128) {
        throw new AppError({
            statusCode: 400,
            code: "VALIDATION_ERROR",
            message: "Idempotency-Key header (1-128 chars) is required",
        });
    }
    return key.trim();
}

export async function requireSession(
    request: FastifyRequest,
    deps: ApiDependencies,
): Promise<AuthenticatedContext> {
    const cookies = parseCookies(request.headers.cookie);
    const context = await resolveActiveSession(
        deps.db,
        cookies[SESSION_COOKIE],
        deps.env.AB_SESSION_TTL_DAYS,
    );
    if (!context) {
        throw new AppError({
            statusCode: 401,
            code: "UNAUTHORIZED",
            message: "Valid session required",
        });
    }
    return context;
}

export async function enforceRateLimit(
    reply: FastifyReply,
    rateLimiter: RateLimiter,
    key: string,
    limit: number,
    windowMs: number,
): Promise<void> {
    const res = await rateLimiter.consume(key, limit, windowMs);
    reply.header("X-RateLimit-Limit", String(res.limit));
    reply.header("X-RateLimit-Remaining", String(res.remaining));
    if (!res.allowed) {
        reply.header("Retry-After", String(Math.ceil(res.retryAfterMs / 1000)));
        throw new AppError({
            statusCode: 429,
            code: "RATE_LIMIT_EXCEEDED",
            message: "Too many requests, please retry later",
            retryable: true,
            retryAfterMs: res.retryAfterMs,
        });
    }
}
