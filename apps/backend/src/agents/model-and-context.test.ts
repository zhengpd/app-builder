import { describe, expect, it } from "vite-plus/test";
import { AppError } from "../domains/errors.js";
import {
    buildCompactedEpochSummary,
    pruneEpochMessagesTier1,
    reconstructColdResumeContext,
    shouldCompactContext,
    type EpochProtocolMessage,
} from "./context-compactor.js";
import {
    MockModelProviderAdapter,
    ModelGateway,
    ProviderRequestError,
    normalizeModelUsage,
    resolveFallbackEndpoints,
    routeModelEndpoint,
    type ModelEndpointConfig,
    type ModelPricingSnapshot,
    type ModelProfile,
} from "./model-gateway.js";
import { DeepSeekOpenAiCompatibleAdapter } from "./model-adapters.js";
import { buildRecoveredMessages } from "../orchestration/context-epoch.js";
import { assembleAgentPrompt } from "./prompt-assembler.js";

const DEEPSEEK_PRICING: ModelPricingSnapshot = {
    inputPerMillionUsd: 0.27,
    cacheReadPerMillionUsd: 0.07,
    cacheWritePerMillionUsd: 0,
    outputPerMillionUsd: 1.1,
    currency: "USD",
    capturedAt: "2026-01-01T00:00:00Z",
};

const TEXT_ENDPOINT: ModelEndpointConfig = {
    id: "deepseek-chat",
    provider: "deepseek",
    protocol: "openai_compatible",
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    modelName: "deepseek-chat",
    supportsVision: false,
    supportsToolCalling: true,
    supportsStreaming: true,
    supportsStructuredJson: true,
    contextWindowTokens: 64_000,
    maxOutputTokens: 8_192,
    pricingPerMillion: DEEPSEEK_PRICING,
};

const VISION_ENDPOINT: ModelEndpointConfig = {
    ...TEXT_ENDPOINT,
    id: "deepseek-vl-fallback",
    modelName: "deepseek-vl",
    supportsVision: true,
};

const TEST_PROFILE: ModelProfile = {
    id: "mvp-default",
    routing: {
        planning: "deepseek-chat",
        coding: "deepseek-chat",
        designVision: "deepseek-vl-fallback",
        verification: "deepseek-chat",
        summarization: "deepseek-chat",
        impactAnalysis: "deepseek-chat",
    },
    endpoints: {
        "deepseek-chat": TEXT_ENDPOINT,
        "deepseek-vl-fallback": VISION_ENDPOINT,
    },
    fallbackEndpointIds: {
        coding: ["deepseek-vl-fallback"],
    },
};

describe("model-gateway", () => {
    it("rejects image inputs on non-vision endpoints with MODEL_CAPABILITY_MISSING_VISION", () => {
        const imageReq = {
            purpose: "coding" as const,
            messages: [
                {
                    role: "user" as const,
                    content: [
                        { type: "image" as const, imageUrl: "https://example.local/ref.png" },
                    ],
                },
            ],
        };
        let caught: unknown;
        try {
            routeModelEndpoint(TEST_PROFILE, imageReq);
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(AppError);
        expect((caught as AppError).statusCode).toBe(422);
        expect((caught as AppError).code).toBe("MODEL_CAPABILITY_MISSING_VISION");
    });

    it("routes image inputs when endpoint supports vision and filters fallbacks safely", () => {
        const imgMsg = [
            {
                role: "user" as const,
                content: [{ type: "image" as const, imageUrl: "https://example.local/d.png" }],
            },
        ];
        expect(
            routeModelEndpoint(TEST_PROFILE, { purpose: "designVision", messages: imgMsg }).id,
        ).toBe("deepseek-vl-fallback");
        expect(
            resolveFallbackEndpoints(TEST_PROFILE, { purpose: "coding", messages: imgMsg }).map(
                (e) => e.id,
            ),
        ).toEqual(["deepseek-vl-fallback"]);
    });

    it("normalizes DeepSeek usage without double-counting reasoning tokens and computes USD cost", () => {
        const reported = normalizeModelUsage(
            {
                prompt_tokens: 1_000_000,
                prompt_cache_hit_tokens: 600_000,
                completion_tokens: 500_000,
                completion_tokens_details: { reasoning_tokens: 200_000 },
            },
            DEEPSEEK_PRICING,
        );

        expect(reported.total_input_tokens).toBe(1_000_000);
        expect(reported.cache_read_tokens).toBe(600_000);
        expect(reported.uncached_input_tokens).toBe(400_000);
        expect(reported.cache_write_tokens).toBe(0);
        expect(reported.output_tokens).toBe(500_000);
        expect(reported.reasoning_tokens).toBe(200_000);
        expect(reported.usage_source).toBe("reported");
        // (400k * 0.27 + 600k * 0.07 + 500k * 1.1) / 1M = 0.70
        expect(reported.cost_usd).toBeCloseTo(0.7, 6);

        const unknown = normalizeModelUsage(undefined, DEEPSEEK_PRICING);
        expect(unknown.usage_source).toBe("unknown");
        expect(unknown.cost_usd).toBe(0);
        expect(unknown.reasoning_tokens).toBeNull();
        expect(normalizeModelUsage({}, DEEPSEEK_PRICING).usage_source).toBe("unknown");
        expect(
            normalizeModelUsage({ prompt_tokens: 10, completion_tokens: -1 }, DEEPSEEK_PRICING)
                .usage_source,
        ).toBe("unknown");
    });

    it("retries transient 429 errors with exponential backoff and assembles streaming tool calls", async () => {
        const delays: number[] = [];
        const adapter = new MockModelProviderAdapter((_endpoint, _req, attempt) => {
            if (attempt <= 2) {
                throw new ProviderRequestError({
                    message: "Rate limited",
                    statusCode: 429,
                    retryable: true,
                });
            }
            return [
                {
                    type: "tool_call_delta",
                    index: 0,
                    id: "call_1",
                    name: "repo_read_file",
                    argumentsDelta: '{"path":',
                },
                { type: "tool_call_delta", index: 0, argumentsDelta: '"src/index.ts"}' },
                {
                    type: "usage",
                    usage: {
                        prompt_tokens: 1000,
                        prompt_cache_hit_tokens: 400,
                        completion_tokens: 200,
                    },
                },
                { type: "done", finishReason: "tool_calls" },
            ];
        });

        const gateway = new ModelGateway(TEST_PROFILE, adapter, {
            maxRetries: 3,
            baseDelayMs: 1000,
            sleep: async (ms) => {
                delays.push(ms);
            },
        });

        const result = await gateway.complete({
            purpose: "coding",
            messages: [{ role: "user", content: [{ type: "text", text: "Read index" }] }],
            tools: [{ name: "repo_read_file", description: "Read file", parameters: {} }],
        });

        expect(delays).toEqual([1000, 2000]);
        expect(result.attempts).toBe(3);
        expect(result.toolCalls).toHaveLength(1);
        expect(result.toolCalls[0]?.parsedArguments).toEqual({ path: "src/index.ts" });
    });

    it("releases an attempt when the deadline arrives after reservation and before dispatch", async () => {
        const controller = new AbortController();
        const deadline = new Error("deadline");
        let dispatched = false;
        let settlement: unknown[] | undefined;
        const adapter = new MockModelProviderAdapter(() => {
            dispatched = true;
            return [];
        });
        const gateway = new ModelGateway(TEST_PROFILE, adapter);
        await expect(
            gateway.complete(
                {
                    purpose: "coding",
                    messages: [{ role: "user", content: [{ type: "text", text: "Build" }] }],
                    trackAttempt: async () => {
                        controller.abort(deadline);
                        return async (...args) => {
                            settlement = args;
                        };
                    },
                },
                controller.signal,
            ),
        ).rejects.toBe(deadline);
        expect(dispatched).toBe(false);
        expect(settlement).toEqual([null, deadline, false]);
    });

    it("records an interrupted stream and never publishes its partial tool call", async () => {
        const controller = new AbortController();
        const deadline = new Error("deadline");
        let settlement: unknown[] | undefined;
        const adapter = new MockModelProviderAdapter(async function* () {
            yield {
                type: "tool_call_delta",
                index: 0,
                id: "partial",
                name: "fs_write_file",
                argumentsDelta: "{",
            };
            controller.abort(deadline);
            throw deadline;
        });
        const gateway = new ModelGateway(TEST_PROFILE, adapter);
        await expect(
            gateway.complete(
                {
                    purpose: "coding",
                    messages: [{ role: "user", content: [{ type: "text", text: "Build" }] }],
                    trackAttempt:
                        async () =>
                        async (...args) => {
                            settlement = args;
                        },
                },
                controller.signal,
            ),
        ).rejects.toBe(deadline);
        expect(settlement).toEqual([null, deadline, true]);
    });

    it("rejects incomplete stream without finish_reason as STREAM_INTERRUPTED", async () => {
        const adapter = new MockModelProviderAdapter(() => [
            {
                type: "tool_call_delta",
                index: 0,
                id: "c1",
                name: "fs_write_file",
                argumentsDelta: '{"path":',
            },
        ]);
        const gateway = new ModelGateway(TEST_PROFILE, adapter, { maxRetries: 0 });

        await expect(
            gateway.complete({
                purpose: "coding",
                messages: [{ role: "user", content: [{ type: "text", text: "Write file" }] }],
            }),
        ).rejects.toMatchObject({ operationErrorCode: "STREAM_INTERRUPTED" });
    });
});

describe("context-compactor", () => {
    it("selects none, tier1_prune, tier2_checkpoint based on effective budget thresholds", () => {
        const base = {
            contextWindowTokens: 100_000,
            outputReserveTokens: 10_000,
            nextToolReserveTokens: 10_000,
        };
        expect(shouldCompactContext({ ...base, currentTokens: 50_000 }).action).toBe("none");
        expect(shouldCompactContext({ ...base, currentTokens: 53_000 }).action).toBe("tier1_prune");
        expect(shouldCompactContext({ ...base, currentTokens: 60_000 }).action).toBe(
            "tier2_checkpoint",
        );
        expect(
            shouldCompactContext({
                ...base,
                currentTokens: 10_000,
                forceOnContextLengthExceeded: true,
            }).action,
        ).toBe("tier2_checkpoint");
    });

    it("prunes stale tool pairs together in Tier 1 and blocks Tier 2 when unknown tool calls exist", () => {
        const messages: EpochProtocolMessage[] = [
            {
                sequence: 1,
                turnIndex: 1,
                role: "assistant",
                content: "call repo_read_file",
                toolCallPairId: "pair-1",
                referencedFilePath: "src/app.ts",
                contentRef: "src/app.ts@sha1",
            },
            {
                sequence: 2,
                turnIndex: 1,
                role: "tool",
                content: "old file content",
                toolCallPairId: "pair-1",
                referencedFilePath: "src/app.ts",
                contentRef: "src/app.ts@sha1",
            },
            { sequence: 3, turnIndex: 8, role: "assistant", content: "latest edit summary" },
        ];

        const pruned = pruneEpochMessagesTier1(messages, 8, new Set(["src/app.ts"]));
        expect(pruned[0]?.content).toBe("[pruned: src/app.ts@sha1]");
        expect(pruned[1]?.content).toBe("[pruned: src/app.ts@sha1]");
        expect(pruned[2]?.content).toBe("latest edit summary");

        expect(() =>
            buildCompactedEpochSummary({
                epochNumber: 1,
                originalGoal: "Add billing page",
                approvedScope: "Billing summary view",
                inputRevision: 2,
                modifiedFiles: ["src/billing.ts"],
                completedSideEffects: [],
                unresolvedIssues: [],
                referencedArtifactIds: ["art_1"],
                messages,
                toolCalls: [{ toolCallId: "tc_1", toolName: "artifact_write", status: "unknown" }],
            }),
        ).toThrowError(AppError);

        const summary = buildCompactedEpochSummary({
            epochNumber: 1,
            originalGoal: "Add billing page",
            approvedScope: "Billing summary view",
            inputRevision: 2,
            modifiedFiles: ["src/billing.ts"],
            completedSideEffects: ["wrote plan artifact"],
            unresolvedIssues: [],
            referencedArtifactIds: ["art_1"],
            messages,
            toolCalls: [{ toolCallId: "tc_1", toolName: "artifact_write", status: "succeeded" }],
        });
        expect(summary.nextEpochNumber).toBe(2);
        expect(summary.preservedRecentMessages.map((m) => m.sequence)).toEqual([3]);
    });

    it("reconstructs cold resume context preserving active requirements, lineage memories, and checkpoint", () => {
        const resumed = reconstructColdResumeContext({
            projectId: "proj_1",
            baseVersionId: "ver_2",
            baseVersionLineageIds: ["ver_1", "ver_2"],
            requirements: [
                { id: "r1", title: "Auth login", status: "active" },
                { id: "r2", title: "Old guest mode", status: "superseded" },
            ],
            acceptanceCriteria: [
                { id: "ac1", description: "401 on unauthorized API", blocking: true },
            ],
            projectMemories: [
                { id: "m1", versionId: "ver_1", category: "arch", summary: "SQLite Drizzle" },
                { id: "m2", versionId: "ver_3_future", category: "arch", summary: "Future" },
            ],
            conversationSummaries: [
                { id: "s2", summary: "Added auth", coveredUntilSequence: 20 },
                { id: "s1", summary: "Created app", coveredUntilSequence: 10 },
            ],
            recentVisibleMessages: [{ role: "user", content: "Add dark mode" }],
        });

        expect(resumed.epochNumber).toBe(1);
        expect(resumed.activeRequirements.map((r) => r.id)).toEqual(["r1"]);
        expect(resumed.lineageMemories.map((m) => m.id)).toEqual(["m1"]);
        expect(resumed.verifiedSummaries.map((s) => s.id)).toEqual(["s1", "s2"]);
        expect(resumed.acceptanceCriteria).toHaveLength(1);
    });
});

describe("prompt-assembler", () => {
    it("assembles all 5 roles with stable prefixDigest, locale rules, and Visual Edit ref handling", () => {
        const roles = [
            "product_manager",
            "architect",
            "designer",
            "engineer",
            "qa_engineer",
        ] as const;

        for (const role of roles) {
            const result = assembleAgentPrompt({
                role,
                mode: "build",
                userLocale: "zh-CN",
                baseVersionId: "ver_1",
            });
            expect(result.segments.stableSystemPrefix).toContain("zh-CN");
            expect(result.segments.stableSystemPrefix).toContain("request_external_api_downgrade");
            expect(result.segments.stableSystemPrefix).toContain("Never leak secrets");
            expect(result.prefixDigest).toHaveLength(64);
        }

        const visualEditRef = {
            sourceFile: "src/client/App.tsx",
            line: 42,
            col: 9,
            elementLabel: "HeroButton",
        };
        const first = assembleAgentPrompt({
            role: "engineer",
            mode: "build",
            userLocale: "en-US",
            baseVersionId: "ver_2",
            visualEditRef,
            tools: [
                { name: "z_tool", description: "Z", parameters: { b: 2, a: 1 } },
                { name: "a_tool", description: "A", parameters: { d: 4, c: 3 } },
            ],
            dynamicTailHints: ["Budget at 70%"],
        });
        const second = assembleAgentPrompt({
            role: "engineer",
            mode: "build",
            userLocale: "en-US",
            baseVersionId: "ver_2",
            visualEditRef,
            tools: [
                { name: "a_tool", description: "A", parameters: { c: 3, d: 4 } },
                { name: "z_tool", description: "Z", parameters: { a: 1, b: 2 } },
            ],
            dynamicTailHints: ["Budget at 80%"],
        });

        expect(first.activeSkills).toContain("visual-edit-precision");
        expect(first.segments.versionAndTaskBaseline).toContain("src/client/App.tsx:42:9");
        expect(first.prefixDigest).toBe(second.prefixDigest);
        expect(first.systemPrompt).toBe(second.systemPrompt);
        expect(first.systemPrompt).not.toContain("Budget at 70%");
        expect(first.segments.dynamicTail).toBe("Budget at 70%");
    });
});

describe("request window preflight", () => {
    it("rejects an oversized request before invoking the adapter", async () => {
        const endpoint = { ...TEXT_ENDPOINT, contextWindowTokens: 10_000 };
        const profile = { ...TEST_PROFILE, endpoints: { [endpoint.id]: endpoint } };
        const adapter = new MockModelProviderAdapter(() => {
            throw new Error("Adapter must not be reached");
        });
        const gateway = new ModelGateway(profile, adapter);
        await expect(
            gateway.complete({
                purpose: "coding",
                messages: [
                    { role: "user", content: [{ type: "text", text: "需求".repeat(20_000) }] },
                ],
            }),
        ).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    });
});

describe("provider context limits", () => {
    it("does not drop a tool schema property named image_url from the estimate", () => {
        const gateway = new ModelGateway(TEST_PROFILE, new MockModelProviderAdapter(() => []));
        const request = { purpose: "coding" as const, messages: [] };
        const budget = gateway.measure({
            ...request,
            tools: [
                {
                    name: "record_image",
                    description: "Record an image reference",
                    parameters: {
                        type: "object",
                        properties: {
                            image_url: { type: "string", description: "x".repeat(12_000) },
                        },
                    },
                },
            ],
        });
        expect(budget.estimatedTokens - gateway.measure(request).estimatedTokens).toBeGreaterThan(
            4_000,
        );
    });

    it("classifies provider overflow without including upstream content in the error", async () => {
        const adapter = new DeepSeekOpenAiCompatibleAdapter({
            resolveApiKey: () => "test",
            fetchFn: async () =>
                Response.json(
                    {
                        error: {
                            code: "context_length_exceeded",
                            message: "upstream-only diagnostic",
                        },
                    },
                    { status: 400 },
                ),
        });
        const gateway = new ModelGateway(TEST_PROFILE, adapter);
        await expect(gateway.complete({ purpose: "coding", messages: [] })).rejects.toMatchObject({
            contextOverflow: true,
            message: "Upstream provider HTTP 400",
        });
    });
});

describe("recovered context replay from redacted journal", () => {
    it("does not feed redacted file bodies or snippets back to the model as code", () => {
        const rows = [
            {
                role: "assistant",
                contentBlocks: [
                    { type: "text", text: "Field password: [redacted]; noted." },
                    {
                        type: "tool_call",
                        callId: "c1",
                        name: "fs_patch_file",
                        argumentsJson: JSON.stringify({
                            path: "src/web/api.ts",
                            target: "password: [redacted];",
                            replacement: "password: [redacted];",
                        }),
                    },
                ],
            },
            {
                role: "tool",
                contentBlocks: [
                    {
                        type: "tool_result",
                        callId: "c1",
                        name: "fs_patch_file",
                        content: "password: [redacted];",
                    },
                ],
            },
        ];
        const messages = buildRecoveredMessages(rows);
        const callPart = messages[0]?.content.find((part) => part.type === "tool_call");
        const resultPart = messages[1]?.content.find((part) => part.type === "tool_result");
        expect(
            callPart && callPart.type === "tool_call" ? JSON.parse(callPart.argumentsJson) : {},
        ).toEqual({
            path: "src/web/api.ts",
        });
        expect(resultPart && resultPart.type === "tool_result" ? resultPart.content : "").toContain(
            "Historical tool output omitted",
        );
        expect(JSON.stringify(messages)).not.toContain("[redacted]");
    });
});
