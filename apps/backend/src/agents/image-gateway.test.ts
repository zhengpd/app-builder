import { describe, expect, it } from "vite-plus/test";
import { loadBackendEnv } from "../config/env.js";
import {
    createDefaultImageGateway,
    ImageGateway,
    MockImageAdapter,
    VolcengineSeedreamAdapter,
    type ImageEndpointConfig,
} from "./image-gateway.js";
import { ProviderRequestError } from "./model-gateway.js";

const VALID_PNG_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const SEEDREAM_ENDPOINT: ImageEndpointConfig = {
    id: "volcengine-seedream",
    provider: "volcengine_seedream",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    apiKeyEnv: "VOLCENGINE_ARK_API_KEY",
    modelName: "doubao-seedream-4-5-251128",
    defaultSize: "2K",
    pricePerImageUsd: 0.04,
    timeoutMs: 5000,
};

describe("ImageGateway & VolcengineSeedreamAdapter", () => {
    it("sends Volcengine Seedream b64_json request and validates PNG magic bytes", async () => {
        let capturedUrl = "";
        let capturedAuth = "";
        let capturedBody: Record<string, unknown> = {};
        const adapter = new VolcengineSeedreamAdapter({
            resolveApiKey: () => "ark-test-key",
            fetchImpl: async (input, init) => {
                capturedUrl = String(input);
                const headers = init?.headers as Record<string, string>;
                capturedAuth = headers.Authorization ?? "";
                capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
                return new Response(
                    JSON.stringify({
                        model: "doubao-seedream-4-5-251128",
                        data: [
                            { b64_json: VALID_PNG_B64, size: "2048x2048", output_format: "png" },
                        ],
                        usage: { generated_images: 1, total_tokens: 16384 },
                    }),
                    { status: 200, headers: { "x-request-id": "req-ark-1" } },
                );
            },
        });

        let settledCost = 0;
        const gateway = new ImageGateway(SEEDREAM_ENDPOINT, adapter);
        const result = await gateway.generate({
            prompt: "Clean light SaaS kanban dashboard UI mockup",
            trackAttempt: async (_ep, reserved) => {
                expect(reserved).toBe(0.04);
                return async (res) => {
                    settledCost = res?.costUsd ?? 0;
                };
            },
        });

        expect(capturedUrl).toBe("https://ark.cn-beijing.volces.com/api/v3/images/generations");
        expect(capturedAuth).toBe("Bearer ark-test-key");
        expect(capturedBody).toMatchObject({
            model: "doubao-seedream-4-5-251128",
            size: "2K",
            response_format: "b64_json",
            output_format: "png",
            watermark: false,
        });
        expect(result.mimeType).toBe("image/png");
        expect(result.generatedImages).toBe(1);
        expect(result.costUsd).toBe(0.04);
        expect(settledCost).toBe(0.04);
        expect(result.providerRequestId).toBe("req-ark-1");
    });

    it("maps HTTP errors, invalid base64, and content rejections to non-retryable IMAGE_GENERATION_FAILED", async () => {
        const statuses = [401, 429, 500];
        for (const status of statuses) {
            const adapter = new VolcengineSeedreamAdapter({
                resolveApiKey: () => "ark-test-key",
                fetchImpl: async () => new Response("rejected by provider", { status }),
            });
            const gateway = new ImageGateway(SEEDREAM_ENDPOINT, adapter);
            let settlementDispatched: boolean | undefined;
            await expect(
                gateway.generate({
                    prompt: "test",
                    trackAttempt: async () => async (_res, _err, dispatched) => {
                        settlementDispatched = dispatched;
                    },
                }),
            ).rejects.toMatchObject({
                statusCode: status,
                retryable: false,
                operationErrorCode: "IMAGE_GENERATION_FAILED",
                requestDispatched: true,
            });
            expect(settlementDispatched).toBe(true);
        }

        const badMagicAdapter = new VolcengineSeedreamAdapter({
            resolveApiKey: () => "ark-test-key",
            fetchImpl: async () =>
                new Response(
                    JSON.stringify({
                        data: [{ b64_json: Buffer.from("not-an-image").toString("base64") }],
                    }),
                    { status: 200 },
                ),
        });
        await expect(
            new ImageGateway(SEEDREAM_ENDPOINT, badMagicAdapter).generate({ prompt: "bad magic" }),
        ).rejects.toBeInstanceOf(ProviderRequestError);
    });

    it("fails with IMAGE_GENERATION_UNCONFIGURED without dispatching when provider or key is missing", async () => {
        const unconfigured = createDefaultImageGateway(
            loadBackendEnv({ AB_IMAGE_PROVIDER: "none" }),
        );
        expect(unconfigured.isConfigured()).toBe(false);
        await expect(unconfigured.generate({ prompt: "design" })).rejects.toMatchObject({
            operationErrorCode: "IMAGE_GENERATION_UNCONFIGURED",
            requestDispatched: false,
        });

        const missingKey = createDefaultImageGateway(
            loadBackendEnv({
                AB_IMAGE_PROVIDER: "volcengine_seedream",
                VOLCENGINE_ARK_API_KEY: "",
            }),
        );
        expect(missingKey.isConfigured()).toBe(false);
        await expect(missingKey.generate({ prompt: "design" })).rejects.toBeInstanceOf(
            ProviderRequestError,
        );
    });

    it("propagates external AbortSignal and handles timeouts cleanly", async () => {
        const controller = new AbortController();
        const customReason = new Error("user_interrupt");
        controller.abort(customReason);
        const gateway = new ImageGateway(SEEDREAM_ENDPOINT, new MockImageAdapter());
        await expect(gateway.generate({ prompt: "design" }, controller.signal)).rejects.toBe(
            customReason,
        );

        const slowAdapter = new VolcengineSeedreamAdapter({
            resolveApiKey: () => "ark-test-key",
            fetchImpl: async (_input, init) =>
                new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener("abort", () =>
                        reject(init.signal?.reason ?? new Error("aborted")),
                    );
                }),
        });
        const fastTimeoutGateway = new ImageGateway(
            { ...SEEDREAM_ENDPOINT, timeoutMs: 30 },
            slowAdapter,
        );
        await expect(fastTimeoutGateway.generate({ prompt: "slow" })).rejects.toMatchObject({
            statusCode: 408,
            operationErrorCode: "IMAGE_GENERATION_FAILED",
            requestDispatched: true,
        });
    });

    it("supports MockImageAdapter for offline pipeline tests", async () => {
        const gateway = createDefaultImageGateway(loadBackendEnv({ AB_IMAGE_PROVIDER: "mock" }));
        expect(gateway.isConfigured()).toBe(true);
        const result = await gateway.generate({ prompt: "clean dashboard" });
        expect(result.mimeType).toBe("image/png");
        expect(result.data.length).toBeGreaterThan(20);
    });

    it("marks pre-dispatch DNS errors as not dispatched and retries DB settlement without re-calling provider", async () => {
        const dnsAdapter = new VolcengineSeedreamAdapter({
            resolveApiKey: () => "ark-test-key",
            fetchImpl: async () => {
                throw Object.assign(new TypeError("fetch failed"), {
                    cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }),
                });
            },
        });
        let settledDispatched: boolean | undefined;
        await expect(
            new ImageGateway(SEEDREAM_ENDPOINT, dnsAdapter).generate({
                prompt: "dns fail",
                trackAttempt: async () => async (_res, _err, dispatched) => {
                    settledDispatched = dispatched;
                },
            }),
        ).rejects.toMatchObject({ requestDispatched: false });
        expect(settledDispatched).toBe(false);

        let providerCalls = 0;
        let settleCalls = 0;
        const gateway = new ImageGateway(
            SEEDREAM_ENDPOINT,
            new MockImageAdapter(async () => {
                providerCalls += 1;
                return {
                    data: Buffer.from(VALID_PNG_B64, "base64"),
                    mimeType: "image/png",
                    generatedImages: 1,
                };
            }),
        );
        const res = await gateway.generate({
            prompt: "retry settle only",
            trackAttempt: async () => async (result) => {
                settleCalls += 1;
                expect(result?.costUsd).toBe(0.04);
                if (settleCalls === 1) throw new Error("transient DB deadlock");
            },
        });
        expect(res.mimeType).toBe("image/png");
        expect(providerCalls).toBe(1);
        expect(settleCalls).toBe(2);
    });
});
