import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { loadBackendEnv } from "../config/env.js";
import { detectAllowedVideoMime } from "../infrastructure/crypto.js";
import { isExcludedProjectPath } from "../infrastructure/git/bare-repo-manager.js";
import { createZipArchive } from "../infrastructure/git/zip-writer.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";
import { isExplicitVideoGenerationRequest } from "../orchestration/intent/video-intent.js";
import {
    assertSafeResolvedVideoUrl,
    assertSafeVideoDownloadUrl,
    createDefaultVideoGateway,
    MOCK_MP4_BUFFER,
    MockVideoAdapter,
    VideoGateway,
    VolcengineSeedanceAdapter,
    type VideoEndpointConfig,
} from "./video-gateway.js";

const SEEDANCE_ENDPOINT: VideoEndpointConfig = {
    id: "volcengine-seedance",
    provider: "volcengine_seedance",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    apiKeyEnv: "VOLCENGINE_ARK_API_KEY",
    modelName: "doubao-seedance-2-6-261215",
    pricePerJobUsd: 0.35,
    safetyMaxBytes: 1024,
    softWarnBytes: 256,
    pollIntervalMs: 5000,
    maxWaitMs: 600_000,
};

const tempDirs: string[] = [];

afterEach(async () => {
    while (tempDirs.length > 0) {
        await rm(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("VideoGateway & VolcengineSeedanceAdapter", () => {
    it("submits Seedance 2.6 task, polls status, cancels via DELETE, and streams valid MP4 into ObjectStore", async () => {
        const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
        const adapter = new VolcengineSeedanceAdapter({
            resolveApiKey: () => "ark-video-key",
            dnsLookup: (async () => [{ address: "1.1.1.1", family: 4 }]) as never,
            fetchImpl: async (input, init) => {
                const url = String(input);
                const method = init?.method ?? "GET";
                const body = init?.body
                    ? (JSON.parse(String(init.body)) as Record<string, unknown>)
                    : undefined;
                calls.push({ method, url, body });
                if (method === "POST") {
                    return new Response(JSON.stringify({ id: "cgt-20261229-001" }), {
                        status: 200,
                        headers: { "x-request-id": "req-seedance-1" },
                    });
                }
                if (method === "GET" && url.includes("/contents/generations/tasks/")) {
                    return new Response(
                        JSON.stringify({
                            status: "succeeded",
                            content: { video_url: "https://cdn.volces.com/video-001.mp4" },
                            usage: { duration_sec: 5 },
                        }),
                        { status: 200 },
                    );
                }
                if (method === "GET" && url === "https://cdn.volces.com/video-001.mp4") {
                    return new Response(MOCK_MP4_BUFFER, {
                        status: 200,
                        headers: { "content-length": String(MOCK_MP4_BUFFER.length) },
                    });
                }
                if (method === "DELETE") {
                    return new Response(null, { status: 204 });
                }
                return new Response("unexpected", { status: 500 });
            },
        });

        const dir = await mkdtemp(path.join(os.tmpdir(), "ab-video-unit-"));
        tempDirs.push(dir);
        const store = createLocalObjectStore(dir);
        const gateway = new VideoGateway(SEEDANCE_ENDPOINT, adapter);

        const submitted = await gateway.submitTask({
            prompt: "Slow motion pour-over coffee",
            durationSec: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            outputFormat: "mp4",
            generateAudio: false,
        });
        expect(submitted.providerTaskId).toBe("cgt-20261229-001");
        expect(calls[0]?.body).toMatchObject({
            model: "doubao-seedance-2-6-261215",
            resolution: "720p",
            duration: 5,
            ratio: "16:9",
            output_format: "mp4",
            generate_audio: false,
        });

        const polled = await gateway.pollTask(submitted.providerTaskId);
        expect(polled.status).toBe("succeeded");
        expect(polled.videoUrl).toBe("https://cdn.volces.com/video-001.mp4");

        const stored = await gateway.downloadToStore(polled.videoUrl!, store);
        expect(stored.sizeBytes).toBe(MOCK_MP4_BUFFER.length);
        expect(detectAllowedVideoMime(stored.headerBytes)).toBe("video/mp4");
        expect(await store.get(stored.storageKey)).toEqual(MOCK_MP4_BUFFER);

        await gateway.cancelTask(submitted.providerTaskId);
        expect(calls.some((c) => c.method === "DELETE")).toBe(true);
    });

    it("blocks SSRF download URLs, rejects non-video magic bytes, and enforces safety fuse", async () => {
        expect(() => assertSafeVideoDownloadUrl("http://cdn.volces.com/v.mp4")).toThrow();
        expect(() => assertSafeVideoDownloadUrl("https://127.0.0.1/v.mp4")).toThrow();
        expect(() => assertSafeVideoDownloadUrl("https://169.254.169.254/latest")).toThrow();
        expect(() => assertSafeVideoDownloadUrl("https://10.0.0.5/v.mp4")).toThrow();
        expect(() => assertSafeVideoDownloadUrl("https://localhost/v.mp4")).toThrow();
        expect(() => assertSafeVideoDownloadUrl("https://[::ffff:127.0.0.1]/v.mp4")).toThrow();
        expect(() =>
            assertSafeVideoDownloadUrl("https://[::ffff:169.254.169.254]/v.mp4"),
        ).toThrow();
        expect(() => assertSafeVideoDownloadUrl("https://[fe90::1]/v.mp4")).toThrow();
        expect(() => assertSafeVideoDownloadUrl("https://cdn.volces.com:8443/v.mp4")).toThrow();
        expect(() => assertSafeVideoDownloadUrl("https://redis/v.mp4")).toThrow();

        await expect(
            assertSafeResolvedVideoUrl("https://evil.example.com/v.mp4", (async () => [
                { address: "127.0.0.1", family: 4 },
            ]) as never),
        ).rejects.toThrow();

        const avifHeader = Buffer.from([
            0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
        ]);
        expect(detectAllowedVideoMime(avifHeader)).toBeNull();

        const dir = await mkdtemp(path.join(os.tmpdir(), "ab-video-unit-"));
        tempDirs.push(dir);
        const store = createLocalObjectStore(dir);

        const badMagic = new VideoGateway(
            SEEDANCE_ENDPOINT,
            new MockVideoAdapter({ videoBuffer: Buffer.from("not-a-valid-video-payload") }),
        );
        await expect(
            badMagic.downloadToStore("https://cdn.volces.com/bad.mp4", store),
        ).rejects.toMatchObject({ operationErrorCode: "VIDEO_GENERATION_FAILED" });

        const oversizedBuf = Buffer.concat([MOCK_MP4_BUFFER, Buffer.alloc(2048, 1)]);
        const oversized = new VideoGateway(
            SEEDANCE_ENDPOINT,
            new MockVideoAdapter({ videoBuffer: oversizedBuf }),
        );
        await expect(
            oversized.downloadToStore("https://cdn.volces.com/huge.mp4", store),
        ).rejects.toMatchObject({ operationErrorCode: "VIDEO_RESULT_SAFETY_LIMIT_EXCEEDED" });
    });

    it("creates unconfigured, mock, and Seedance gateways from BackendEnv and detects video intent", () => {
        expect(
            createDefaultVideoGateway(loadBackendEnv({ AB_VIDEO_PROVIDER: "none" })).isConfigured(),
        ).toBe(false);
        expect(
            createDefaultVideoGateway(
                loadBackendEnv({
                    AB_VIDEO_PROVIDER: "volcengine_seedance",
                    VOLCENGINE_ARK_API_KEY: "",
                }),
            ).isConfigured(),
        ).toBe(false);
        const mockGw = createDefaultVideoGateway(loadBackendEnv({ AB_VIDEO_PROVIDER: "mock" }));
        expect(mockGw.isConfigured()).toBe(true);
        expect(mockGw.getEndpoint()?.modelName).toBe("doubao-seedance-2-6-261215");

        expect(isExplicitVideoGenerationRequest("帮我生成一段5秒手冲咖啡背景视频")).toBe(true);
        expect(isExplicitVideoGenerationRequest("Generate a 5s hero background video")).toBe(true);
        expect(isExplicitVideoGenerationRequest("帮我做一个视频播放器网站")).toBe(false);
        expect(isExplicitVideoGenerationRequest("Build a video player app")).toBe(false);
    });

    it("excludes public/media videos from Bare Git and preserves binary Buffers in ZIP archive", () => {
        expect(isExcludedProjectPath("public/media/hero-v1.mp4")).toBe(true);
        expect(isExcludedProjectPath("public/media/hero-v1.webm")).toBe(true);
        expect(isExcludedProjectPath("src/web/App.tsx")).toBe(false);

        const zip = createZipArchive({
            "README.md": "# Demo",
            "public/media/hero.mp4": MOCK_MP4_BUFFER,
        });
        expect(zip.includes(MOCK_MP4_BUFFER)).toBe(true);
    });
});
