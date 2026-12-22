import { estimateOpenAiInputTokens } from "./model-adapters.js";
import type { OperationErrorCode } from "@app-builder/contracts";
import { AppError } from "../domains/errors.js";

export type ModelPurpose =
    | "planning"
    | "coding"
    | "designVision"
    | "verification"
    | "summarization"
    | "impactAnalysis";

export type UsageSource = "reported" | "estimated" | "unknown";

export interface ModelPricingSnapshot {
    readonly inputPerMillionUsd: number;
    readonly cacheReadPerMillionUsd: number;
    readonly cacheWritePerMillionUsd?: number;
    readonly outputPerMillionUsd: number;
    readonly currency: "USD";
    readonly capturedAt?: string;
}

export interface ModelEndpointConfig {
    readonly id: string;
    readonly provider: "deepseek" | "openai_compatible" | "mock";
    readonly protocol: "openai_compatible";
    readonly baseUrl: string;
    readonly apiKeyEnv: string;
    readonly modelName: string;
    readonly supportsVision: boolean;
    readonly supportsToolCalling: boolean;
    readonly supportsStreaming: boolean;
    readonly supportsStructuredJson: boolean;
    readonly contextWindowTokens: number;
    readonly maxOutputTokens: number;
    readonly pricingPerMillion: ModelPricingSnapshot;
}

export interface ModelProfile {
    readonly id: string;
    readonly routing: Record<ModelPurpose, string>;
    readonly endpoints: Record<string, ModelEndpointConfig>;
    readonly fallbackEndpointIds?: Partial<Record<ModelPurpose, readonly string[]>>;
}

export type UnifiedMessagePart =
    | { readonly type: "text"; readonly text: string }
    | {
          readonly type: "image";
          readonly imageUrl: string;
          readonly mimeType?: string;
          readonly assetId?: string;
      }
    | { readonly type: "file"; readonly path: string; readonly content: string }
    | {
          readonly type: "tool_call";
          readonly callId: string;
          readonly name: string;
          readonly argumentsJson: string;
      }
    | {
          readonly type: "tool_result";
          readonly callId: string;
          readonly name: string;
          readonly content: string;
      }
    | { readonly type: "artifact_ref"; readonly artifactId: string; readonly kind: string };

export interface UnifiedMessage {
    readonly role: "system" | "user" | "assistant" | "tool";
    readonly preserveInContext?: boolean;
    readonly content: readonly UnifiedMessagePart[];
}

export interface ModelToolSchema {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
}

export interface ModelCompletionRequest {
    readonly purpose: ModelPurpose;
    readonly messages: readonly UnifiedMessage[];
    readonly tools?: readonly ModelToolSchema[];
    readonly maxOutputTokens?: number;
    readonly temperature?: number;
    readonly allowFallback?: boolean;
    readonly onTextDelta?: (delta: string) => void;
    readonly trackAttempt?: (
        endpoint: ModelEndpointConfig,
        budget: { estimatedTokens: number; outputReserve: number },
    ) => Promise<(result: ModelCompletionResult | null, error?: unknown) => Promise<void>>;
}

export interface RawDeepSeekUsage {
    readonly prompt_tokens?: number;
    readonly prompt_cache_hit_tokens?: number;
    readonly prompt_cache_miss_tokens?: number;
    readonly cache_write_tokens?: number;
    readonly completion_tokens?: number;
    readonly reasoning_tokens?: number;
    readonly completion_tokens_details?: {
        readonly reasoning_tokens?: number;
    };
}

export interface NormalizedModelUsage {
    readonly total_input_tokens: number;
    readonly uncached_input_tokens: number;
    readonly cache_read_tokens: number;
    readonly cache_write_tokens: number;
    readonly output_tokens: number;
    readonly reasoning_tokens: number | null;
    readonly usage_source: UsageSource;
    readonly cost_usd: number;
    readonly pricing_snapshot: ModelPricingSnapshot;
}

export type ModelStreamChunk =
    | { readonly type: "text_delta"; readonly text: string }
    | { readonly type: "reasoning_delta"; readonly text: string }
    | {
          readonly type: "tool_call_delta";
          readonly index: number;
          readonly id?: string;
          readonly name?: string;
          readonly argumentsDelta?: string;
      }
    | { readonly type: "usage"; readonly usage: RawDeepSeekUsage }
    | {
          readonly type: "done";
          readonly finishReason: "stop" | "tool_calls" | "length" | "content_filter";
      };

export interface AssembledToolCall {
    readonly id: string;
    readonly name: string;
    readonly argumentsJson: string;
    readonly parsedArguments: Record<string, unknown>;
}

export interface ModelCompletionResult {
    readonly endpointId: string;
    readonly modelName: string;
    readonly text: string;
    readonly reasoningText: string;
    readonly toolCalls: readonly AssembledToolCall[];
    readonly finishReason: "stop" | "tool_calls" | "length" | "content_filter";
    readonly usage: NormalizedModelUsage;
    readonly attempts: number;
}

export interface ModelProviderAdapter {
    streamChat(
        endpoint: ModelEndpointConfig,
        request: ModelCompletionRequest,
        signal?: AbortSignal,
    ): AsyncIterable<ModelStreamChunk>;
}

export class ProviderRequestError extends Error {
    readonly statusCode?: number;
    readonly retryable: boolean;
    readonly retryAfterMs?: number;
    readonly contextOverflow: boolean;
    readonly operationErrorCode?: OperationErrorCode;
    endpointId?: string;
    modelName?: string;

    constructor(options: {
        message: string;
        statusCode?: number;
        retryable: boolean;
        retryAfterMs?: number;
        contextOverflow?: boolean;
        operationErrorCode?: OperationErrorCode;
        endpointId?: string;
        modelName?: string;
    }) {
        super(options.message);
        this.name = "ProviderRequestError";
        this.statusCode = options.statusCode;
        this.retryable = options.retryable;
        this.retryAfterMs = options.retryAfterMs;
        this.contextOverflow = options.contextOverflow ?? false;
        this.operationErrorCode = options.operationErrorCode;
        this.endpointId = options.endpointId;
        this.modelName = options.modelName;
    }
}

export function requestContainsImages(messages: readonly UnifiedMessage[]): boolean {
    return messages.some((msg) => msg.content.some((part) => part.type === "image"));
}

function assertEndpointCapabilities(
    endpoint: ModelEndpointConfig,
    request: ModelCompletionRequest,
): void {
    if (requestContainsImages(request.messages) && !endpoint.supportsVision) {
        throw new AppError({
            statusCode: 422,
            code: "MODEL_CAPABILITY_MISSING_VISION",
            message: `Endpoint '${endpoint.id}' (${endpoint.modelName}) does not support vision inputs.`,
            details: { endpointId: endpoint.id, purpose: request.purpose },
        });
    }
    if ((request.tools?.length ?? 0) > 0 && !endpoint.supportsToolCalling) {
        throw new AppError({
            statusCode: 422,
            code: "VALIDATION_ERROR",
            message: `Endpoint '${endpoint.id}' does not support tool calling.`,
            details: {
                endpointId: endpoint.id,
                missingCapability: "MODEL_CAPABILITY_MISSING_TOOL_CALLING",
            },
        });
    }
}

export function routeModelEndpoint(
    profile: ModelProfile,
    request: ModelCompletionRequest,
): ModelEndpointConfig {
    const endpointId = profile.routing[request.purpose];
    const endpoint = profile.endpoints[endpointId];
    if (!endpoint) {
        throw new AppError({
            statusCode: 422,
            code: "VALIDATION_ERROR",
            message: `No model endpoint configured for purpose '${request.purpose}'.`,
            details: { purpose: request.purpose, endpointId },
        });
    }
    assertEndpointCapabilities(endpoint, request);
    return endpoint;
}

export function resolveFallbackEndpoints(
    profile: ModelProfile,
    request: ModelCompletionRequest,
): ModelEndpointConfig[] {
    const fallbackIds = profile.fallbackEndpointIds?.[request.purpose] ?? [];
    const needsVision = requestContainsImages(request.messages);
    const needsTools = (request.tools?.length ?? 0) > 0;
    const compatible: ModelEndpointConfig[] = [];

    for (const id of fallbackIds) {
        const candidate = profile.endpoints[id];
        if (!candidate) continue;
        if (needsVision && !candidate.supportsVision) continue;
        if (needsTools && !candidate.supportsToolCalling) continue;
        compatible.push(candidate);
    }
    return compatible;
}

export function normalizeModelUsage(
    rawUsage: RawDeepSeekUsage | null | undefined,
    pricingSnapshot: ModelPricingSnapshot,
    source?: UsageSource,
): NormalizedModelUsage {
    if (!rawUsage) {
        return {
            total_input_tokens: 0,
            uncached_input_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            output_tokens: 0,
            reasoning_tokens: null,
            usage_source: source ?? "unknown",
            cost_usd: 0,
            pricing_snapshot: pricingSnapshot,
        };
    }

    const totalInput = Math.max(0, rawUsage.prompt_tokens ?? 0);
    const cacheRead = Math.min(totalInput, Math.max(0, rawUsage.prompt_cache_hit_tokens ?? 0));
    const uncachedInput =
        rawUsage.prompt_cache_miss_tokens !== undefined
            ? Math.max(0, rawUsage.prompt_cache_miss_tokens)
            : Math.max(0, totalInput - cacheRead);
    const cacheWrite = Math.max(0, rawUsage.cache_write_tokens ?? 0);
    const outputTokens = Math.max(0, rawUsage.completion_tokens ?? 0);
    const reasoningRaw =
        rawUsage.completion_tokens_details?.reasoning_tokens ?? rawUsage.reasoning_tokens;
    const reasoningTokens = reasoningRaw !== undefined ? Math.max(0, reasoningRaw) : null;

    const costUsd = computeUsdCost(
        { uncachedInput, cacheRead, cacheWrite, outputTokens },
        pricingSnapshot,
    );

    return {
        total_input_tokens: totalInput,
        uncached_input_tokens: uncachedInput,
        cache_read_tokens: cacheRead,
        cache_write_tokens: cacheWrite,
        output_tokens: outputTokens,
        reasoning_tokens: reasoningTokens,
        usage_source: source ?? "reported",
        cost_usd: costUsd,
        pricing_snapshot: pricingSnapshot,
    };
}

function computeUsdCost(
    tokens: {
        uncachedInput: number;
        cacheRead: number;
        cacheWrite: number;
        outputTokens: number;
    },
    pricing: ModelPricingSnapshot,
): number {
    const rawCost =
        (tokens.uncachedInput * pricing.inputPerMillionUsd +
            tokens.cacheRead * pricing.cacheReadPerMillionUsd +
            tokens.cacheWrite * (pricing.cacheWritePerMillionUsd ?? 0) +
            tokens.outputTokens * pricing.outputPerMillionUsd) /
        1_000_000;
    return Number(rawCost.toFixed(8));
}

export {
    DeepSeekOpenAiCompatibleAdapter,
    MockModelProviderAdapter,
    type MockTurnHandler,
} from "./model-adapters.js";

export interface ModelGatewayOptions {
    readonly maxRetries?: number;
    readonly baseDelayMs?: number;
    readonly sleep?: (ms: number) => Promise<void>;
}

interface ToolAccumulator {
    id: string;
    name: string;
    argumentsJson: string;
}

function finalizeToolCalls(accumulators: Map<number, ToolAccumulator>): AssembledToolCall[] {
    const ordered = [...accumulators.entries()].sort(([a], [b]) => a - b);
    return ordered.map(([, item]) => {
        const parsed = JSON.parse(item.argumentsJson) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new ProviderRequestError({
                message: `Tool '${item.name}' arguments must be a JSON object.`,
                retryable: false,
                operationErrorCode: "STREAM_INTERRUPTED",
            });
        }
        return {
            id: item.id,
            name: item.name,
            argumentsJson: item.argumentsJson,
            parsedArguments: parsed as Record<string, unknown>,
        };
    });
}

async function consumeModelStream(
    stream: AsyncIterable<ModelStreamChunk>,
    endpoint: ModelEndpointConfig,
    attempts: number,
    onTextDelta?: (delta: string) => void,
): Promise<ModelCompletionResult> {
    let text = "";
    let reasoningText = "";
    let rawUsage: RawDeepSeekUsage | undefined;
    let finishReason: "stop" | "tool_calls" | "length" | "content_filter" | undefined;
    const toolAcc = new Map<number, ToolAccumulator>();

    for await (const chunk of stream) {
        if (chunk.type === "text_delta") {
            text += chunk.text;
            onTextDelta?.(chunk.text);
        } else if (chunk.type === "reasoning_delta") reasoningText += chunk.text;
        else if (chunk.type === "usage") rawUsage = chunk.usage;
        else if (chunk.type === "done") finishReason = chunk.finishReason;
        else if (chunk.type === "tool_call_delta") {
            const prev = toolAcc.get(chunk.index) ?? { id: "", name: "", argumentsJson: "" };
            toolAcc.set(chunk.index, {
                id: chunk.id ?? prev.id,
                name: chunk.name ?? prev.name,
                argumentsJson: prev.argumentsJson + (chunk.argumentsDelta ?? ""),
            });
        }
    }

    if (!finishReason) {
        throw new ProviderRequestError({
            message: "Model stream ended before finish_reason was received.",
            retryable: false,
            operationErrorCode: "STREAM_INTERRUPTED",
        });
    }

    return {
        endpointId: endpoint.id,
        modelName: endpoint.modelName,
        text,
        reasoningText,
        toolCalls: finishReason === "tool_calls" ? finalizeToolCalls(toolAcc) : [],
        finishReason,
        usage: normalizeModelUsage(rawUsage, endpoint.pricingPerMillion),
        attempts,
    };
}

function measureRequest(endpoint: ModelEndpointConfig, request: ModelCompletionRequest) {
    const outputReserve = request.maxOutputTokens ?? endpoint.maxOutputTokens;
    const toolReserve = request.tools?.length ? 2048 : 0;
    return {
        estimatedTokens: estimateOpenAiInputTokens(endpoint, request),
        effectiveBudget:
            endpoint.contextWindowTokens -
            outputReserve -
            toolReserve -
            Math.floor(endpoint.contextWindowTokens * 0.1),
        outputReserve,
        toolReserve,
        contextWindowTokens: endpoint.contextWindowTokens,
    };
}

export class ModelGateway {
    private readonly profile: ModelProfile;
    private readonly adapter: ModelProviderAdapter;
    private readonly maxRetries: number;
    private readonly baseDelayMs: number;
    private readonly sleep: (ms: number) => Promise<void>;

    constructor(
        profile: ModelProfile,
        adapter: ModelProviderAdapter,
        options?: ModelGatewayOptions,
    ) {
        this.profile = profile;
        this.adapter = adapter;
        this.maxRetries = options?.maxRetries ?? 3;
        this.baseDelayMs = options?.baseDelayMs ?? 1000;
        this.sleep = options?.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    }

    endpoint(request: ModelCompletionRequest): ModelEndpointConfig {
        return routeModelEndpoint(this.profile, request);
    }

    measure(request: ModelCompletionRequest) {
        return measureRequest(routeModelEndpoint(this.profile, request), request);
    }

    async complete(
        request: ModelCompletionRequest,
        signal?: AbortSignal,
    ): Promise<ModelCompletionResult> {
        const primary = routeModelEndpoint(this.profile, request);
        const candidates = [
            primary,
            ...(request.allowFallback ? resolveFallbackEndpoints(this.profile, request) : []),
        ];
        let lastError: unknown;

        for (const endpoint of candidates) {
            try {
                const budget = measureRequest(endpoint, request);
                if (budget.estimatedTokens > budget.effectiveBudget) {
                    lastError = new AppError({
                        statusCode: 422,
                        code: "BUDGET_EXCEEDED",
                        message: "Model input exceeds the effective context budget.",
                    });
                    continue;
                }
                return await this.runWithRetry(endpoint, request, signal);
            } catch (error) {
                lastError = error;
                if (error instanceof AppError) throw error;
                if (
                    error instanceof ProviderRequestError &&
                    !error.retryable &&
                    !request.allowFallback
                ) {
                    throw error;
                }
            }
        }
        throw lastError;
    }

    private async runWithRetry(
        endpoint: ModelEndpointConfig,
        request: ModelCompletionRequest,
        signal?: AbortSignal,
    ): Promise<ModelCompletionResult> {
        let attempt = 0;
        while (true) {
            signal?.throwIfAborted();
            attempt += 1;
            const settle = await request.trackAttempt?.(
                endpoint,
                measureRequest(endpoint, request),
            );
            let completion: ModelCompletionResult;
            let streamed = false;
            try {
                const stream = this.adapter.streamChat(endpoint, request, signal);
                completion = await consumeModelStream(stream, endpoint, attempt, (delta) => {
                    streamed = true;
                    request.onTextDelta?.(delta);
                });
            } catch (error) {
                if (error instanceof ProviderRequestError) {
                    error.endpointId ??= endpoint.id;
                    error.modelName ??= endpoint.modelName;
                }
                await settle?.(null, error);
                const canRetry =
                    error instanceof ProviderRequestError &&
                    error.retryable &&
                    !streamed &&
                    !signal?.aborted &&
                    attempt <= this.maxRetries;
                if (!canRetry) throw error;
                const delayMs = error.retryAfterMs ?? this.baseDelayMs * 2 ** (attempt - 1);
                await this.sleep(delayMs);
                continue;
            }
            await settle?.(completion);
            return completion;
        }
    }
}
