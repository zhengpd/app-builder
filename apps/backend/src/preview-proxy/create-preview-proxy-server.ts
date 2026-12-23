import type { FastifyReply, FastifyRequest } from "fastify";
import { Redis } from "ioredis";
import type { Logger } from "pino";
import type { BackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import type { ReadinessProbe } from "../infrastructure/readiness.js";
import { createBaseServer, type AppServer } from "../api/create-base-server.js";
import {
    buildPreviewSecurityHeaders,
    validatePreviewGeneration,
    type PreviewSecurityHeaderOptions,
} from "./preview-guard.js";
import { signPreviewCookie, verifyPreviewCookie, verifyPreviewTicket } from "./preview-ticket.js";
import type { PreviewRuntimeResolver, ResolvedPreviewRecord } from "./preview-runtime-manager.js";
import { buildVisualEditBridgeScript } from "./visual-edit-bridge.js";

export {
    assertPreviewGeneration,
    buildPreviewSecurityHeaders,
    validatePreviewGeneration,
    validateVisualEditMessage,
    visualEditMessageSchema,
    type PreviewGenerationCheckInput,
    type PreviewGenerationCheckResult,
    type PreviewSecurityHeaderOptions,
    type PreviewSecurityHeaders,
    type ValidateVisualEditMessageInput,
    type ValidateVisualEditMessageResult,
    type VisualEditMessage,
} from "./preview-guard.js";

export const PREVIEW_INVALIDATION_CHANNEL = "ab:preview:invalidate";

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PREVIEW_COOKIE_NAME = "ab_preview";
const PREVIEW_COOKIE_TTL_MS = 2 * 60 * 60 * 1000;
const STRIPPED_REQUEST_HEADERS = new Set([
    "cookie",
    "host",
    "connection",
    "content-length",
    "transfer-encoding",
]);
const FORWARDED_RESPONSE_HEADERS = [
    "content-type",
    "cache-control",
    "etag",
    "last-modified",
    "location",
] as const;

export function extractPreviewSubdomain(hostHeader: string, baseDomain: string): string | null {
    const hostname = hostHeader.split(":")[0]?.toLowerCase() ?? "";
    const suffix = `.${baseDomain.toLowerCase()}`;
    if (!hostname.endsWith(suffix)) {
        return null;
    }
    const label = hostname.slice(0, -suffix.length);
    return DNS_LABEL_RE.test(label) ? label : null;
}

export interface PreviewProxyDeps {
    readonly env: BackendEnv;
    readonly db: AppDatabase;
    readonly runtimeManager: PreviewRuntimeResolver;
    readonly fetchImpl?: typeof fetch;
    readonly redisUrl?: string;
}

export interface PreviewProxyServerOptions {
    logger: Logger;
    probes: readonly ReadinessProbe[];
    securityHeaders?: PreviewSecurityHeaderOptions;
    deps?: PreviewProxyDeps;
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
    if (!cookieHeader) {
        return null;
    }
    for (const part of cookieHeader.split(";")) {
        const eqIdx = part.indexOf("=");
        if (eqIdx <= 0) {
            continue;
        }
        const key = part.slice(0, eqIdx).trim();
        if (key === name) {
            return part.slice(eqIdx + 1).trim();
        }
    }
    return null;
}

function isPreviewUnavailable(record: ResolvedPreviewRecord): boolean {
    if (record.status === "revoked" || record.status === "expired") {
        return true;
    }
    const now = Date.now();
    if (record.accessExpiresAt && record.accessExpiresAt.getTime() < now) {
        return true;
    }
    if (record.kind === "share_demo") {
        if (record.shareRevokedAt) {
            return true;
        }
        if (record.shareExpiresAt && record.shareExpiresAt.getTime() <= now) {
            return true;
        }
        if (record.demoSessionStatus && record.demoSessionStatus !== "active") {
            return true;
        }
    }
    return false;
}

function buildUpstreamHeaders(request: FastifyRequest): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.headers)) {
        const lower = key.toLowerCase();
        if (STRIPPED_REQUEST_HEADERS.has(lower) || value === undefined) {
            continue;
        }
        out[lower] = Array.isArray(value) ? value.join(", ") : value;
    }
    return out;
}

function serializeRequestBody(request: FastifyRequest): string | Uint8Array | undefined {
    const method = request.method.toUpperCase();
    if (
        method === "GET" ||
        method === "HEAD" ||
        request.body === undefined ||
        request.body === null
    ) {
        return undefined;
    }
    if (Buffer.isBuffer(request.body)) {
        return new Uint8Array(request.body);
    }
    if (typeof request.body === "string") {
        return request.body;
    }
    return JSON.stringify(request.body);
}

function previewCookieAttrs(env: PreviewProxyDeps["env"]): string {
    const appUrl = new URL(env.AB_APP_ORIGIN);
    const nonLocalHttpOrigin =
        appUrl.protocol === "http:" &&
        appUrl.hostname !== "localhost" &&
        !appUrl.hostname.endsWith(".localhost");
    const usePartitionedCrossSite =
        !nonLocalHttpOrigin &&
        (env.NODE_ENV === "production" || env.AB_PREVIEW_BASE_DOMAIN.toLowerCase() === "localhost");
    return usePartitionedCrossSite
        ? "Path=/; HttpOnly; SameSite=None; Secure; Partitioned"
        : "Path=/; HttpOnly; SameSite=Lax";
}

async function handleExchangeRoute(
    deps: PreviewProxyDeps,
    request: FastifyRequest,
    reply: FastifyReply,
): Promise<void> {
    const subdomain = extractPreviewSubdomain(
        request.headers.host ?? "",
        deps.env.AB_PREVIEW_BASE_DOMAIN,
    );
    if (!subdomain) {
        reply.code(404).send({ error: { code: "NOT_FOUND", message: "Invalid preview host" } });
        return;
    }
    const query = request.query as Record<string, unknown>;
    const ticket = typeof query.ticket === "string" ? query.ticket : "";
    const verified = verifyPreviewTicket(deps.env.AB_PREVIEW_COOKIE_SECRET, ticket, subdomain);
    if (!verified) {
        reply.code(401).send({
            error: { code: "UNAUTHORIZED", message: "Invalid or expired preview ticket" },
        });
        return;
    }
    const record = await deps.runtimeManager.resolvePreviewBySubdomain(subdomain);
    if (!record || record.previewId !== verified.previewId) {
        reply.code(404).send({ error: { code: "NOT_FOUND", message: "Preview not found" } });
        return;
    }
    if (isPreviewUnavailable(record)) {
        reply
            .code(410)
            .send({ error: { code: "PREVIEW_GONE", message: "Preview is no longer available" } });
        return;
    }
    const signedCookie = signPreviewCookie(deps.env.AB_PREVIEW_COOKIE_SECRET, {
        previewId: record.previewId,
        subdomainLabel: subdomain,
        runtimeGeneration: record.previewRuntimeGeneration,
        exp: Date.now() + PREVIEW_COOKIE_TTL_MS,
    });
    const cookieAttrs = previewCookieAttrs(deps.env);
    reply.header("Set-Cookie", `${PREVIEW_COOKIE_NAME}=${signedCookie}; ${cookieAttrs}`);
    reply.redirect("/", 302);
}

async function forwardToUpstream(
    deps: PreviewProxyDeps,
    upstreamBase: string,
    request: FastifyRequest,
    reply: FastifyReply,
): Promise<void> {
    const targetUrl = `${upstreamBase.replace(/\/+$/, "")}${request.url}`;
    const fetchImpl = deps.fetchImpl ?? fetch;
    const upstreamRes = await fetchImpl(targetUrl, {
        method: request.method,
        headers: buildUpstreamHeaders(request),
        body: serializeRequestBody(request),
        redirect: "manual",
    });
    reply.code(upstreamRes.status);
    for (const headerName of FORWARDED_RESPONSE_HEADERS) {
        const value = upstreamRes.headers.get(headerName);
        if (value !== null) {
            reply.header(headerName, value);
        }
    }
    const payload = Buffer.from(await upstreamRes.arrayBuffer());
    reply.send(payload);
}

async function resolveAuthorizedPreview(
    deps: PreviewProxyDeps,
    request: FastifyRequest,
    reply: FastifyReply,
): Promise<{ record: ResolvedPreviewRecord; runtimeGeneration: number } | null> {
    const subdomain = extractPreviewSubdomain(
        request.headers.host ?? "",
        deps.env.AB_PREVIEW_BASE_DOMAIN,
    );
    if (!subdomain) {
        reply.code(404).send({ error: { code: "NOT_FOUND", message: "Invalid preview host" } });
        return null;
    }
    const rawCookie = parseCookieValue(request.headers.cookie, PREVIEW_COOKIE_NAME);
    const cookiePayload = rawCookie
        ? verifyPreviewCookie(deps.env.AB_PREVIEW_COOKIE_SECRET, rawCookie, subdomain)
        : null;
    if (!cookiePayload) {
        reply
            .code(401)
            .send({ error: { code: "UNAUTHORIZED", message: "Preview session required" } });
        return null;
    }
    const record = await deps.runtimeManager.resolvePreviewBySubdomain(subdomain);
    if (!record || record.previewId !== cookiePayload.previewId) {
        reply.code(404).send({ error: { code: "NOT_FOUND", message: "Preview not found" } });
        return null;
    }
    if (isPreviewUnavailable(record)) {
        reply
            .code(410)
            .send({ error: { code: "PREVIEW_GONE", message: "Preview is no longer available" } });
        return null;
    }
    return { record, runtimeGeneration: cookiePayload.runtimeGeneration };
}

async function handleProxyRequest(
    deps: PreviewProxyDeps,
    request: FastifyRequest,
    reply: FastifyReply,
): Promise<void> {
    if (request.url.startsWith("/health/")) {
        reply.callNotFound();
        return;
    }
    const resolved = await resolveAuthorizedPreview(deps, request, reply);
    if (!resolved) {
        return;
    }
    const { record, runtimeGeneration } = resolved;
    const check = validatePreviewGeneration({
        method: request.method,
        previewRuntimeGeneration: runtimeGeneration,
        envRuntimeGeneration: record.envRuntimeGeneration,
        previewVersionId: record.previewVersionId ?? undefined,
        envActiveVersionId: record.envActiveVersionId ?? undefined,
    });
    if (!check.ok) {
        reply.code(409).send({
            error: {
                code: check.code,
                message: check.message,
                details: check.details,
            },
        });
        return;
    }
    const upstreamBase = await deps.runtimeManager.ensureRunningEndpoint(record);
    await forwardToUpstream(deps, upstreamBase, request, reply);
}

function handleInvalidationMessage(
    runtimeManager: PreviewRuntimeResolver,
    rawMessage: string,
): void {
    const trimmed = rawMessage.trim();
    if (!trimmed) {
        return;
    }
    try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === "object" && parsed !== null) {
            const payload = parsed as { subdomainLabel?: unknown; projectPublicId?: unknown };
            if (typeof payload.subdomainLabel === "string" && payload.subdomainLabel) {
                runtimeManager.invalidateSubdomain?.(payload.subdomainLabel);
            }
            if (typeof payload.projectPublicId === "string" && payload.projectPublicId) {
                runtimeManager.invalidateProject?.(payload.projectPublicId);
            }
            return;
        }
    } catch {
        // Plain-text subdomain label fallback.
    }
    runtimeManager.invalidateSubdomain?.(trimmed);
}

function subscribePreviewInvalidations(
    app: AppServer,
    deps: PreviewProxyDeps,
    logger: Logger,
): void {
    if (!deps.redisUrl) {
        return;
    }
    const subscriber = new Redis(deps.redisUrl, { maxRetriesPerRequest: null });
    subscriber.on("error", (err: unknown) => {
        logger.warn({ err }, "preview_invalidation_subscriber_error");
    });
    subscriber.on("message", (channel: string, message: string) => {
        if (channel === PREVIEW_INVALIDATION_CHANNEL) {
            handleInvalidationMessage(deps.runtimeManager, message);
        }
    });
    void subscriber.subscribe(PREVIEW_INVALIDATION_CHANNEL).catch((err: unknown) => {
        logger.warn({ err }, "preview_invalidation_subscribe_failed");
    });
    app.addHook("onClose", async () => {
        await subscriber.unsubscribe(PREVIEW_INVALIDATION_CHANNEL).catch(() => {});
        await subscriber.quit().catch(() => {
            subscriber.disconnect();
        });
    });
}

function registerPreviewRoutes(app: AppServer, deps: PreviewProxyDeps): void {
    const bridgeScript = buildVisualEditBridgeScript({
        appOrigin: deps.env.AB_APP_ORIGIN,
        allowLocalhost: deps.env.NODE_ENV !== "production",
    });
    app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => {
        done(null, body);
    });
    app.get("/__ab/visual-edit-bridge.js", async (_request, reply) => {
        reply
            .header("Content-Type", "application/javascript; charset=utf-8")
            .header("Cache-Control", "no-cache")
            .send(bridgeScript);
    });
    app.get("/__ab/exchange", async (request, reply) => {
        await handleExchangeRoute(deps, request, reply);
    });
    app.all("/*", async (request, reply) => {
        await handleProxyRequest(deps, request, reply);
    });
}

export function createPreviewProxyServer(options: PreviewProxyServerOptions): AppServer {
    const app = createBaseServer({
        service: "preview-proxy",
        logger: options.logger,
        probes: options.probes,
    });

    const securityOptions =
        options.securityHeaders ??
        (options.deps
            ? {
                  appOrigin: options.deps.env.AB_APP_ORIGIN,
                  allowLocalhost: options.deps.env.NODE_ENV !== "production",
              }
            : undefined);

    if (securityOptions) {
        const headers = buildPreviewSecurityHeaders(securityOptions);
        app.addHook("onSend", async (request, reply, payload) => {
            if (!request.url.startsWith("/health/")) {
                for (const [name, value] of Object.entries(headers)) {
                    reply.header(name, value);
                }
            }
            return payload;
        });
    }

    if (options.deps) {
        registerPreviewRoutes(app, options.deps);
        subscribePreviewInvalidations(app, options.deps, options.logger);
    }

    return app;
}
