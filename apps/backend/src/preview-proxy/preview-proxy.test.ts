import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { loadBackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import { createLogger } from "../infrastructure/logger.js";
import {
    PREVIEW_INVALIDATION_CHANNEL,
    createPreviewProxyServer,
} from "./create-preview-proxy-server.js";
import {
    PreviewRuntimeManager,
    type PreviewRuntimeResolver,
    type ResolvedPreviewRecord,
} from "./preview-runtime-manager.js";
import type { SandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import {
    signPreviewCookie,
    signPreviewTicket,
    verifyPreviewCookie,
    verifyPreviewTicket,
} from "./preview-ticket.js";

const TEST_SECRET = "test-preview-cookie-secret-at-least-32-bytes";

interface CapturedUpstreamRequest {
    method: string;
    url: string;
    headers: IncomingMessage["headers"];
    body: string;
}

const activeServers: Server[] = [];

afterEach(async () => {
    while (activeServers.length > 0) {
        const srv = activeServers.pop();
        if (srv) {
            await new Promise<void>((resolve) => srv.close(() => resolve()));
        }
    }
});

async function startMockUpstream(): Promise<{
    baseUrl: string;
    captured: CapturedUpstreamRequest[];
}> {
    const captured: CapturedUpstreamRequest[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            captured.push({
                method: req.method ?? "GET",
                url: req.url ?? "/",
                headers: req.headers,
                body,
            });
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ ok: true, echoedUrl: req.url, echoedBody: body }));
        });
    });
    activeServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as AddressInfo;
    return { baseUrl: `http://127.0.0.1:${address.port}`, captured };
}

function makePreviewRecord(overrides?: Partial<ResolvedPreviewRecord>): ResolvedPreviewRecord {
    return {
        previewRowId: 1n,
        previewId: "prv_test_1",
        projectId: 10n,
        environmentId: 20n,
        envPublicId: "env_test_1",
        subdomainLabel: "pabc123",
        kind: "owner_current",
        status: "ready",
        previewRuntimeGeneration: 1,
        envRuntimeGeneration: 1,
        previewVersionId: "ver_1",
        envActiveVersionId: "ver_1",
        repositoryKey: "repo-test-1",
        commitOid: "abc123",
        gitRef: "refs/heads/main",
        activeSandboxId: 30n,
        activeSandboxExternalId: "sbx-ext-1",
        activeDataGenerationId: 1n,
        accessExpiresAt: new Date(Date.now() + 60_000),
        ...overrides,
    };
}

function createTestProxy(
    record: ResolvedPreviewRecord | null,
    upstreamBaseUrl: string,
    envOverrides: Record<string, string> = {},
) {
    const env = loadBackendEnv({
        NODE_ENV: "test",
        AB_PREVIEW_BASE_DOMAIN: "localhost",
        AB_PREVIEW_COOKIE_SECRET: TEST_SECRET,
        AB_APP_ORIGIN: "http://localhost:5173",
        ...envOverrides,
    });
    const runtimeManager: PreviewRuntimeResolver = {
        resolvePreviewBySubdomain: async (label) =>
            record && record.subdomainLabel === label ? record : null,
        ensureRunningEndpoint: async () => upstreamBaseUrl,
    };
    return createPreviewProxyServer({
        logger: createLogger("preview-proxy", "silent"),
        probes: [async () => ({ name: "mock", ok: true, latencyMs: 1 })],
        deps: {
            env,
            db: {} as AppDatabase,
            runtimeManager,
        },
    });
}

describe("preview-ticket signing and verification", () => {
    it("signs and verifies valid tickets and rejects tampered, wrong-subdomain, or expired ones", () => {
        const ticket = signPreviewTicket(TEST_SECRET, {
            previewId: "prv_1",
            subdomainLabel: "pabc123",
            exp: Date.now() + 60_000,
        });
        expect(verifyPreviewTicket(TEST_SECRET, ticket, "pabc123")).toEqual({
            previewId: "prv_1",
            subdomainLabel: "pabc123",
        });

        const tampered = `${ticket.slice(0, -2)}AA`;
        expect(verifyPreviewTicket(TEST_SECRET, tampered, "pabc123")).toBeNull();
        expect(verifyPreviewTicket(TEST_SECRET, ticket, "otherlabel")).toBeNull();
        expect(
            verifyPreviewTicket("different-secret-32-bytes-minimum!", ticket, "pabc123"),
        ).toBeNull();

        const expired = signPreviewTicket(TEST_SECRET, {
            previewId: "prv_1",
            subdomainLabel: "pabc123",
            exp: Date.now() - 1000,
        });
        expect(verifyPreviewTicket(TEST_SECRET, expired, "pabc123")).toBeNull();
    });

    it("signs and verifies valid cookies and prevents cross-purpose ticket/cookie confusion", () => {
        const cookie = signPreviewCookie(TEST_SECRET, {
            previewId: "prv_1",
            subdomainLabel: "pabc123",
            runtimeGeneration: 2,
            exp: Date.now() + 60_000,
        });
        expect(verifyPreviewCookie(TEST_SECRET, cookie, "pabc123")).toEqual({
            previewId: "prv_1",
            subdomainLabel: "pabc123",
            runtimeGeneration: 2,
        });

        expect(verifyPreviewCookie(TEST_SECRET, `${cookie}x`, "pabc123")).toBeNull();
        expect(verifyPreviewCookie(TEST_SECRET, cookie, "wrongsub")).toBeNull();

        const expiredCookie = signPreviewCookie(TEST_SECRET, {
            previewId: "prv_1",
            subdomainLabel: "pabc123",
            runtimeGeneration: 2,
            exp: Date.now() - 500,
        });
        expect(verifyPreviewCookie(TEST_SECRET, expiredCookie, "pabc123")).toBeNull();

        const ticket = signPreviewTicket(TEST_SECRET, {
            previewId: "prv_1",
            subdomainLabel: "pabc123",
            exp: Date.now() + 60_000,
        });
        expect(verifyPreviewCookie(TEST_SECRET, ticket, "pabc123")).toBeNull();
        expect(verifyPreviewTicket(TEST_SECRET, cookie, "pabc123")).toBeNull();
    });
});

describe("preview proxy /__ab/exchange and reverse proxy", () => {
    it("exchanges a valid ticket for ab_preview cookie and proxies GET/POST to upstream", async () => {
        const upstream = await startMockUpstream();
        const app = createTestProxy(makePreviewRecord(), upstream.baseUrl);
        try {
            const ticket = signPreviewTicket(TEST_SECRET, {
                previewId: "prv_test_1",
                subdomainLabel: "pabc123",
                exp: Date.now() + 60_000,
            });
            const exchangeRes = await app.inject({
                method: "GET",
                url: `/__ab/exchange?ticket=${encodeURIComponent(ticket)}`,
                headers: { host: "pabc123.localhost:4100" },
            });
            expect(exchangeRes.statusCode).toBe(302);
            expect(exchangeRes.headers.location).toBe("/");
            const setCookie = String(exchangeRes.headers["set-cookie"]);
            expect(setCookie).toContain("ab_preview=");
            expect(setCookie).toContain("HttpOnly");
            expect(setCookie).toContain("SameSite=None");
            expect(setCookie).toContain("Secure");
            expect(setCookie).toContain("Partitioned");
            const cookiePair = setCookie.split(";")[0]!;

            const getRes = await app.inject({
                method: "GET",
                url: "/api/items?page=2",
                headers: {
                    host: "pabc123.localhost:4100",
                    cookie: `${cookiePair}; platform_sid=must_not_leak`,
                    "x-custom": "hello",
                },
            });
            expect(getRes.statusCode).toBe(200);
            expect(getRes.json().echoedUrl).toBe("/api/items?page=2");
            expect(getRes.headers["x-content-type-options"]).toBe("nosniff");
            expect(getRes.headers["content-security-policy"]).toContain("frame-ancestors");
            expect(upstream.captured[0]?.headers.cookie).toBeUndefined();
            expect(upstream.captured[0]?.headers["x-custom"]).toBe("hello");

            const postRes = await app.inject({
                method: "POST",
                url: "/api/items",
                headers: {
                    host: "pabc123.localhost:4100",
                    cookie: cookiePair,
                    "content-type": "application/json",
                },
                payload: { title: "task-1" },
            });
            expect(postRes.statusCode).toBe(200);
            expect(JSON.parse(postRes.json().echoedBody)).toEqual({ title: "task-1" });
        } finally {
            await app.close();
        }
    });

    it("enforces host validation, cookie auth, revoked status, and stale-generation write guard", async () => {
        const upstream = await startMockUpstream();
        const staleRecord = makePreviewRecord({
            previewRuntimeGeneration: 1,
            envRuntimeGeneration: 2,
            previewVersionId: "ver_1",
            envActiveVersionId: "ver_2",
        });
        const app = createTestProxy(staleRecord, upstream.baseUrl);
        try {
            const badHost = await app.inject({
                method: "GET",
                url: "/",
                headers: { host: "localhost:4100" },
            });
            expect(badHost.statusCode).toBe(404);

            const noCookie = await app.inject({
                method: "GET",
                url: "/",
                headers: { host: "pabc123.localhost:4100" },
            });
            expect(noCookie.statusCode).toBe(401);

            const staleCookie = signPreviewCookie(TEST_SECRET, {
                previewId: "prv_test_1",
                subdomainLabel: "pabc123",
                runtimeGeneration: 1,
                exp: Date.now() + 60_000,
            });
            const staleGet = await app.inject({
                method: "GET",
                url: "/read",
                headers: {
                    host: "pabc123.localhost:4100",
                    cookie: `ab_preview=${staleCookie}`,
                },
            });
            expect(staleGet.statusCode).toBe(200);

            const stalePost = await app.inject({
                method: "POST",
                url: "/write",
                headers: {
                    host: "pabc123.localhost:4100",
                    cookie: `ab_preview=${staleCookie}`,
                },
                payload: { x: 1 },
            });
            expect(stalePost.statusCode).toBe(409);
            expect(stalePost.json().error.code).toBe("PREVIEW_VERSION_STALE");
        } finally {
            await app.close();
        }
    });

    it("returns 410 when preview is revoked or expired", async () => {
        const upstream = await startMockUpstream();
        const revokedApp = createTestProxy(
            makePreviewRecord({ status: "revoked" }),
            upstream.baseUrl,
        );
        try {
            const cookie = signPreviewCookie(TEST_SECRET, {
                previewId: "prv_test_1",
                subdomainLabel: "pabc123",
                runtimeGeneration: 1,
                exp: Date.now() + 60_000,
            });
            const res = await revokedApp.inject({
                method: "GET",
                url: "/",
                headers: {
                    host: "pabc123.localhost:4100",
                    cookie: `ab_preview=${cookie}`,
                },
            });
            expect(res.statusCode).toBe(410);
        } finally {
            await revokedApp.close();
        }
    });

    it("serves GET /__ab/visual-edit-bridge.js without requiring a preview cookie", async () => {
        const upstream = await startMockUpstream();
        const app = createTestProxy(makePreviewRecord(), upstream.baseUrl);
        try {
            const res = await app.inject({
                method: "GET",
                url: "/__ab/visual-edit-bridge.js",
                headers: { host: "pabc123.localhost:4100" },
            });
            expect(res.statusCode).toBe(200);
            expect(res.headers["content-type"]).toContain("application/javascript");
            expect(res.headers["cache-control"]).toBe("no-cache");
            expect(res.body).toContain("ab.visual_edit.v1");
            expect(res.body).toContain("data-ab-source");
            expect(res.body).toContain("ab:element_selected");
            expect(res.body).toContain("ab:request_region_capture");
            expect(res.body).toContain("ab:region_capture_result");
            expect(res.body).toContain("ab:route_changed");
            expect(PREVIEW_INVALIDATION_CHANNEL).toBe("ab:preview:invalidate");
        } finally {
            await app.close();
        }
    });

    it("invalidates cached preview records via invalidateSubdomain and invalidateProject", async () => {
        let queryCount = 0;
        const dbRow = {
            preview: {
                id: 1n,
                publicId: "prv_cache_1",
                projectId: 10n,
                versionId: 100n,
                subdomainLabel: "pcache1",
                kind: "owner_current",
                status: "ready",
                runtimeGeneration: 1n,
                accessExpiresAt: new Date(Date.now() + 60_000),
            },
            project: { publicId: "prj_cache_1" },
            envRow: {
                id: 20n,
                publicId: "env_cache_1",
                runtimeGeneration: 1n,
                activeVersionId: 100n,
                activeSandboxId: null,
                activeDataGenerationId: 1n,
            },
            version: { publicId: "ver_1", commitOid: "abc123", gitRef: "refs/heads/main" },
            repo: { repositoryKey: "repo-cache" },
            sandbox: null,
            demoSession: null,
            share: null,
        };
        const chain = {
            from: () => chain,
            innerJoin: () => chain,
            leftJoin: () => chain,
            where: () => chain,
            limit: async () => {
                queryCount += 1;
                return [dbRow];
            },
        };
        const mockDb = { select: () => chain } as unknown as AppDatabase;
        const manager = new PreviewRuntimeManager({
            env: loadBackendEnv({ NODE_ENV: "test", AB_PREVIEW_COOKIE_SECRET: TEST_SECRET }),
            db: mockDb,
            sandboxProvider: {} as SandboxProvider,
            logger: createLogger("preview-proxy", "silent"),
        });

        await manager.resolvePreviewBySubdomain("pcache1");
        await manager.resolvePreviewBySubdomain("pcache1");
        expect(queryCount).toBe(1);

        manager.invalidateSubdomain("pcache1");
        await manager.resolvePreviewBySubdomain("pcache1");
        expect(queryCount).toBe(2);

        manager.invalidateProject("prj_cache_1");
        await manager.resolvePreviewBySubdomain("pcache1");
        expect(queryCount).toBe(3);
    });

    it("proxies active share_demo previews and rejects revoked or expired shares with 410", async () => {
        const upstream = await startMockUpstream();
        const activeDemo = makePreviewRecord({
            previewId: "prv_demo_1",
            subdomainLabel: "pdemo1",
            kind: "share_demo",
            demoSessionStatus: "active",
            shareRevokedAt: null,
            shareExpiresAt: new Date(Date.now() + 60_000),
        });
        const activeApp = createTestProxy(activeDemo, upstream.baseUrl);
        try {
            const cookie = signPreviewCookie(TEST_SECRET, {
                previewId: "prv_demo_1",
                subdomainLabel: "pdemo1",
                runtimeGeneration: 1,
                exp: Date.now() + 60_000,
            });
            const okRes = await activeApp.inject({
                method: "GET",
                url: "/demo-home",
                headers: { host: "pdemo1.localhost:4100", cookie: `ab_preview=${cookie}` },
            });
            expect(okRes.statusCode).toBe(200);
            expect(okRes.json().echoedUrl).toBe("/demo-home");
        } finally {
            await activeApp.close();
        }

        const revokedDemoApp = createTestProxy(
            { ...activeDemo, shareRevokedAt: new Date() },
            upstream.baseUrl,
        );
        try {
            const cookie = signPreviewCookie(TEST_SECRET, {
                previewId: "prv_demo_1",
                subdomainLabel: "pdemo1",
                runtimeGeneration: 1,
                exp: Date.now() + 60_000,
            });
            const res = await revokedDemoApp.inject({
                method: "GET",
                url: "/demo-home",
                headers: { host: "pdemo1.localhost:4100", cookie: `ab_preview=${cookie}` },
            });
            expect(res.statusCode).toBe(410);
        } finally {
            await revokedDemoApp.close();
        }
    });
});

it("uses non-Secure SameSite=Lax preview cookies for non-local plain HTTP app origins", async () => {
    const upstream = await startMockUpstream();
    const app = createTestProxy(makePreviewRecord(), upstream.baseUrl, {
        NODE_ENV: "production",
        AB_SESSION_SECRET: "test-session-secret-000000000000000001",
        AB_RECOVERY_KDF_SECRET: "test-recovery-secret-00000000000000002",
        AB_SHARE_CREDENTIAL_KEY_V1: "test-share-key-0000000000000000000003",
        AB_APP_ORIGIN: "http://app.120.79.205.214.sslip.io",
        AB_PREVIEW_BASE_DOMAIN: "120.79.205.214.sslip.io",
    });
    try {
        const ticket = signPreviewTicket(TEST_SECRET, {
            previewId: "prv_test_1",
            subdomainLabel: "pabc123",
            exp: Date.now() + 60_000,
        });
        const exchangeRes = await app.inject({
            method: "GET",
            url: `/__ab/exchange?ticket=${encodeURIComponent(ticket)}`,
            headers: { host: "pabc123.120.79.205.214.sslip.io" },
        });
        expect(exchangeRes.statusCode).toBe(302);
        const setCookie = String(exchangeRes.headers["set-cookie"]);
        expect(setCookie).toContain("SameSite=Lax");
        expect(setCookie).not.toContain("Secure");
        expect(setCookie).not.toContain("Partitioned");

        const headers = {
            host: "pabc123.120.79.205.214.sslip.io",
            cookie: setCookie.split(";")[0]!,
        };
        const proxied = await app.inject({ method: "GET", url: "/", headers });
        expect(proxied.statusCode).toBe(200);
    } finally {
        await app.close();
    }
});
