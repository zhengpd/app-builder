import {
    recoveryAbortRequestSchema,
    recoveryConfirmRequestSchema,
    recoveryInitiateRequestSchema,
    updatePreferencesRequestSchema,
} from "@app-builder/contracts";
import type { AppServer } from "../create-base-server.js";
import {
    RECOVERY_DEVICE_COOKIE,
    SESSION_COOKIE,
    appendSetCookie,
    assertCsrfOrigin,
    enforceRateLimit,
    parseCookies,
    requireIdempotencyKey,
    requireSession,
    type ApiDependencies,
} from "../http-helpers.js";
import { bootstrapSession, updateUserLocale } from "../../domains/identity/session-service.js";
import {
    abortRecovery,
    confirmRecovery,
    initiateRecovery,
    issueRecoveryCode,
} from "../../domains/identity/recovery-service.js";
import { runWithIdempotency } from "../../domains/idempotency/idempotency-service.js";
import { sha256Hex } from "../../infrastructure/crypto.js";
import { AppError } from "../../domains/errors.js";

function formatSessionResponse(ctx: Awaited<ReturnType<typeof requireSession>>) {
    return {
        data: {
            user: { id: ctx.userPublicId, kind: ctx.userKind, locale: ctx.locale },
            workspace: {
                id: ctx.workspacePublicId,
                name: ctx.workspaceName,
                hasRecoveryCode: ctx.hasRecoveryCode,
            },
        },
    };
}

function registerRecoveryCodeAndInitiate(app: AppServer, deps: ApiDependencies): void {
    const secure = deps.env.NODE_ENV === "production";

    app.post("/api/v1/workspace/recovery-code", async (request, reply) => {
        assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
        const ctx = await requireSession(request, deps);
        const idemKey = requireIdempotencyKey(request);
        const outcome = await runWithIdempotency(
            deps.db,
            {
                actorScope: `ws:${ctx.workspacePublicId}`,
                operationType: "recovery_code_issue",
                idempotencyKey: idemKey,
                requestDigest: sha256Hex("issue"),
            },
            async () => {
                const issued = await issueRecoveryCode(deps.db, ctx.workspaceId, ctx.sessionId);
                return { statusCode: 201, payload: { data: issued } };
            },
        );
        return reply.code(outcome.statusCode).send(outcome.payload);
    });

    registerRecoveryInitiate(app, deps, secure);
}

function registerRecoveryInitiate(app: AppServer, deps: ApiDependencies, secure: boolean): void {
    app.post("/api/v1/workspace/recovery/initiate", async (request, reply) => {
        assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
        await enforceRateLimit(
            reply,
            deps.rateLimiter,
            `recovery:${request.ip}`,
            deps.env.AB_RATE_LIMIT_SUBMIT_PER_MIN,
            60_000,
        );
        const body = recoveryInitiateRequestSchema.parse(request.body);
        const res = await initiateRecovery(deps.db, {
            recoveryCode: body.recoveryCode,
            idempotencyKey: requireIdempotencyKey(request),
            recoveryKdfSecret: deps.env.AB_RECOVERY_KDF_SECRET,
        });
        appendSetCookie(reply, RECOVERY_DEVICE_COOKIE, res.deviceToken, {
            maxAgeSec: Math.max(1, Math.ceil((Date.parse(res.expiresAt) - Date.now()) / 1000)),
            secure,
            path: "/api/v1/workspace/recovery",
        });
        return reply.code(200).send({
            data: {
                attemptId: res.attemptId,
                pendingNewCode: res.pendingNewCode,
                expiresAt: res.expiresAt,
            },
        });
    });
}

function registerRecoveryConfirmAndAbort(app: AppServer, deps: ApiDependencies): void {
    const secure = deps.env.NODE_ENV === "production";
    const sessionMaxAge = deps.env.AB_SESSION_TTL_DAYS * 24 * 60 * 60;

    app.post("/api/v1/workspace/recovery/confirm", async (request, reply) => {
        assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
        const idemKey = requireIdempotencyKey(request);
        const body = recoveryConfirmRequestSchema.parse(request.body);
        const cookies = parseCookies(request.headers.cookie);
        const deviceToken = cookies[RECOVERY_DEVICE_COOKIE];
        if (!deviceToken) {
            throw new AppError({
                statusCode: 401,
                code: "UNAUTHORIZED",
                message: "Missing recovery device cookie",
            });
        }
        const confirmed = await confirmRecovery(deps.db, {
            attemptId: body.attemptId,
            deviceToken,
            idempotencyKey: idemKey,
            recoveryKdfSecret: deps.env.AB_RECOVERY_KDF_SECRET,
            sessionTtlDays: deps.env.AB_SESSION_TTL_DAYS,
        });
        appendSetCookie(reply, SESSION_COOKIE, confirmed.sessionToken, {
            maxAgeSec: sessionMaxAge,
            secure,
        });
        return reply.code(200).send({
            data: {
                workspaceId: confirmed.workspaceId,
                locale: confirmed.locale,
                confirmedAt: confirmed.confirmedAt,
            },
        });
    });

    app.post("/api/v1/workspace/recovery/abort", async (request, reply) => {
        assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
        const body = recoveryAbortRequestSchema.parse(request.body);
        const cookies = parseCookies(request.headers.cookie);
        if (cookies[RECOVERY_DEVICE_COOKIE]) {
            await abortRecovery(deps.db, body.attemptId, cookies[RECOVERY_DEVICE_COOKIE]!);
        }
        return reply.code(200).send({ data: { aborted: true } });
    });
}

export function registerSessionRoutes(app: AppServer, deps: ApiDependencies): void {
    const secure = deps.env.NODE_ENV === "production";
    const sessionMaxAge = deps.env.AB_SESSION_TTL_DAYS * 24 * 60 * 60;

    app.get("/api/v1/session", async (request) => {
        const ctx = await requireSession(request, deps);
        return formatSessionResponse(ctx);
    });

    app.post("/api/v1/session/bootstrap", async (request, reply) => {
        assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
        const cookies = parseCookies(request.headers.cookie);
        const { context, newSessionToken } = await bootstrapSession(
            deps.db,
            cookies[SESSION_COOKIE],
            deps.env.AB_SESSION_TTL_DAYS,
        );
        if (newSessionToken) {
            appendSetCookie(reply, SESSION_COOKIE, newSessionToken, {
                maxAgeSec: sessionMaxAge,
                secure,
            });
        }
        return reply.code(newSessionToken ? 201 : 200).send(formatSessionResponse(context));
    });

    app.patch("/api/v1/session/preferences", async (request) => {
        assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
        const ctx = await requireSession(request, deps);
        const body = updatePreferencesRequestSchema.parse(request.body);
        const locale = await updateUserLocale(deps.db, ctx.userId, body.locale);
        return { data: { locale } };
    });

    registerRecoveryCodeAndInitiate(app, deps);
    registerRecoveryConfirmAndAbort(app, deps);
}
