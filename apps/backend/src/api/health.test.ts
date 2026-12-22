import { describe, expect, it } from "vite-plus/test";
import { createApiServer } from "./create-api-server.js";
import {
    createPreviewProxyServer,
    extractPreviewSubdomain,
} from "../preview-proxy/create-preview-proxy-server.js";
import { createWorkerHealthServer } from "../orchestration/create-worker-runtime.js";
import { createLogger } from "../infrastructure/logger.js";

describe("backend health probes and preview host parsing", () => {
    it("serves /health/live and /health/ready across all three service shells", async () => {
        const okProbe = async () => ({ name: "mock", ok: true, latencyMs: 1 });
        const servers = [
            {
                name: "api",
                app: createApiServer({ logger: createLogger("api", "silent"), probes: [okProbe] }),
            },
            {
                name: "preview-proxy",
                app: createPreviewProxyServer({
                    logger: createLogger("preview-proxy", "silent"),
                    probes: [okProbe],
                }),
            },
            {
                name: "worker",
                app: createWorkerHealthServer({
                    logger: createLogger("worker", "silent"),
                    probes: [okProbe],
                }),
            },
        ] as const;

        for (const item of servers) {
            const live = await item.app.inject({ method: "GET", url: "/health/live" });
            expect(live.statusCode).toBe(200);
            expect(live.json().service).toBe(item.name);

            const ready = await item.app.inject({ method: "GET", url: "/health/ready" });
            expect(ready.statusCode).toBe(200);
            expect(ready.json().status).toBe("ok");
            await item.app.close();
        }
    });

    it("returns 503 on /health/ready when a dependency probe fails", async () => {
        const app = createApiServer({
            logger: createLogger("api", "silent"),
            probes: [async () => ({ name: "postgres", ok: false, latencyMs: 5 })],
        });
        const ready = await app.inject({ method: "GET", url: "/health/ready" });
        expect(ready.statusCode).toBe(503);
        expect(ready.json().status).toBe("unavailable");
        await app.close();
    });

    it("extracts valid wildcard preview subdomain labels", () => {
        expect(extractPreviewSubdomain("a8f3k.preview.example.com", "preview.example.com")).toBe(
            "a8f3k",
        );
        expect(extractPreviewSubdomain("abc123.localhost:4100", "localhost")).toBe("abc123");
        expect(
            extractPreviewSubdomain("a.b.preview.example.com", "preview.example.com"),
        ).toBeNull();
        expect(extractPreviewSubdomain("-bad.localhost", "localhost")).toBeNull();
        expect(extractPreviewSubdomain("bad-.localhost", "localhost")).toBeNull();
        expect(extractPreviewSubdomain("localhost", "localhost")).toBeNull();
        expect(extractPreviewSubdomain("evil.other.com", "preview.example.com")).toBeNull();
    });
});
