import { describe, expect, it } from "vite-plus/test";
import {
    ModelGateway,
    normalizeModelUsage,
    type ModelCompletionRequest,
    type ModelCompletionResult,
    type ModelEndpointConfig,
    type ModelProfile,
} from "./model-gateway.js";

const PRICING = {
    inputPerMillionUsd: 1,
    cacheReadPerMillionUsd: 0.2,
    outputPerMillionUsd: 2,
    currency: "USD" as const,
};

function endpoint(id: string): ModelEndpointConfig {
    return {
        id,
        provider: "mock",
        protocol: "openai_compatible",
        baseUrl: "https://example.invalid/v1",
        apiKeyEnv: "UNUSED",
        modelName: id,
        supportsVision: false,
        supportsToolCalling: true,
        supportsStreaming: true,
        supportsStructuredJson: true,
        contextWindowTokens: 100_000,
        maxOutputTokens: 2_000,
        pricingPerMillion: PRICING,
    };
}

function profileWithFallback(): ModelProfile {
    return {
        id: "test",
        routing: {
            planning: "primary",
            coding: "primary",
            designVision: "primary",
            verification: "primary",
            summarization: "primary",
            impactAnalysis: "primary",
        },
        endpoints: { primary: endpoint("primary"), backup: endpoint("backup") },
        fallbackEndpointIds: { coding: ["backup"] },
    };
}

describe("model usage consistency validation", () => {
    it("rejects contradictory or out-of-range cache counts as unknown usage", () => {
        for (const raw of [
            {
                prompt_tokens: 1_000,
                completion_tokens: 10,
                prompt_cache_hit_tokens: 600,
                prompt_cache_miss_tokens: 600,
            },
            { prompt_tokens: 1_000, completion_tokens: 10, prompt_cache_hit_tokens: 1_100 },
            { prompt_tokens: 1_000, completion_tokens: 10, prompt_cache_miss_tokens: 1_100 },
        ]) {
            const usage = normalizeModelUsage(raw, PRICING);
            expect(usage.usage_source).toBe("unknown");
            expect(usage.cost_usd).toBe(0);
        }
    });

    it("derives exact complementary cache counts and preserves sum identity", () => {
        const onlyMiss = normalizeModelUsage(
            { prompt_tokens: 1_000, completion_tokens: 10, prompt_cache_miss_tokens: 600 },
            PRICING,
        );
        expect(onlyMiss.usage_source).toBe("reported");
        expect(onlyMiss.cache_read_tokens + onlyMiss.uncached_input_tokens).toBe(1_000);
        expect(onlyMiss.cache_read_tokens).toBe(400);
    });

    it("keeps nonzero cache writes unknown when write price is missing but settles explicit zero", () => {
        const noWritePrice = { ...PRICING, cacheWritePerMillionUsd: undefined };
        expect(
            normalizeModelUsage(
                { prompt_tokens: 100, completion_tokens: 10, cache_write_tokens: 5 },
                noWritePrice,
            ).usage_source,
        ).toBe("unknown");
        expect(
            normalizeModelUsage(
                { prompt_tokens: 100, completion_tokens: 10, cache_write_tokens: 5 },
                { ...PRICING, cacheWritePerMillionUsd: 0 },
            ).usage_source,
        ).toBe("reported");
    });
});

describe("model gateway settlement reliability", () => {
    it("retries failed DB settlement without re-calling the provider", async () => {
        let modelCalls = 0;
        let settleCalls = 0;
        const gateway = new ModelGateway(
            profileWithFallback(),
            {
                async *streamChat() {
                    modelCalls += 1;
                    yield { type: "text_delta", text: "ok" };
                    yield { type: "usage", usage: { prompt_tokens: 10, completion_tokens: 5 } };
                    yield { type: "done", finishReason: "stop" as const };
                },
            },
            { maxRetries: 0 },
        );
        const request: ModelCompletionRequest = {
            purpose: "coding",
            messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            trackAttempt: async () => async () => {
                settleCalls += 1;
                if (settleCalls <= 2) throw new Error("transient db failure");
            },
        };
        const result = await gateway.complete(request);
        expect(result.text).toBe("ok");
        expect(modelCalls).toBe(1);
        expect(settleCalls).toBe(3);
    });

    it("does not re-send a successful model call to a fallback endpoint when settlement fails", async () => {
        const calledEndpoints: string[] = [];
        const gateway = new ModelGateway(
            profileWithFallback(),
            {
                async *streamChat(ep) {
                    calledEndpoints.push(ep.id);
                    yield { type: "text_delta", text: "ok" };
                    yield { type: "usage", usage: { prompt_tokens: 10, completion_tokens: 5 } };
                    yield { type: "done", finishReason: "stop" as const };
                },
            },
            { maxRetries: 0 },
        );
        await expect(
            gateway.complete({
                purpose: "coding",
                allowFallback: true,
                messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
                trackAttempt: async () => async () => {
                    throw new Error("persistent db failure");
                },
            }),
        ).rejects.toThrow("settlement could not be persisted");
        expect(calledEndpoints).toEqual(["primary"]);
    });

    it("settles reported usage from a stream that breaks during tool-call assembly", async () => {
        let settled: ModelCompletionResult | null | undefined;
        const gateway = new ModelGateway(
            profileWithFallback(),
            {
                async *streamChat() {
                    yield {
                        type: "tool_call_delta",
                        index: 0,
                        id: "c1",
                        name: "fs_write_file",
                        argumentsDelta: "{",
                    };
                    yield { type: "usage", usage: { prompt_tokens: 2_000, completion_tokens: 50 } };
                    yield { type: "done", finishReason: "tool_calls" as const };
                },
            },
            { maxRetries: 0 },
        );
        await expect(
            gateway.complete({
                purpose: "coding",
                messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
                trackAttempt: async () => async (result) => {
                    settled = result;
                },
            }),
        ).rejects.toBeDefined();
        expect(settled).not.toBeNull();
        expect(settled?.usage.usage_source).toBe("reported");
        expect(settled?.usage.cost_usd).toBeGreaterThan(0);
        expect(settled?.finishReason).toBe("length");
    });
});
