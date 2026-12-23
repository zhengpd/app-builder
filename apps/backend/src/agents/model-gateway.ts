import { setTimeout as sleepFor } from "node:timers/promises";
import { estimateOpenAiInputTokens } from "./model-adapters.js";
import type { OperationErrorCode } from "@app-builder/contracts";
import { AppError } from "../domains/errors.js";
import {
    normalizeModelUsage,
    type ModelPricingSnapshot,
    type NormalizedModelUsage,
    type RawDeepSeekUsage,
    type UsageSource,
} from "./model-usage.js";

export type ModelPurpose =
    | "planning"
    | "coding"
    | "designVision"
    | "verification"
    | "summarization"
    | "impactAnalysis";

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
    ) => Promise<
        (
            result: ModelCompletionResult | null,
            error?: unknown,
            dispatched?: boolean,
        ) => Promise<void>
    >;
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
    readonly requestDispatched?: boolean;
    readonly rawUsage?: RawDeepSeekUsage;
    endpointId?: string;
    modelName?: string;

    constructor(options: {
        message: string;
        statusCode?: number;
        retryable: boolean;
        retryAfterMs?: number;
        contextOverflow?: boolean;
        operationErrorCode?: OperationErrorCode;
        requestDispatched?: boolean;
        rawUsage?: RawDeepSeekUsage;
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
        this.requestDispatched = options.requestDispatched;
        this.rawUsage = options.rawUsage;
        this.endpointId = options.endpointId;
        this.modelName = options.modelName;
    }
}

class SettlementPersistError extends Error {
    constructor() {
        super("Model attempt settlement could not be persisted.");
        this.name = "SettlementPersistError";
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

export {
    normalizeModelUsage,
    type ModelPricingSnapshot,
    type NormalizedModelUsage,
    type RawDeepSeekUsage,
    type UsageSource,
};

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

function finalizeToolCallsSafely(
    toolAcc: Map<number, ToolAccumulator>,
    rawUsage?: RawDeepSeekUsage,
): AssembledToolCall[] {
    try {
        return finalizeToolCalls(toolAcc);
    } catch (error) {
        throw new ProviderRequestError({
            message:
                error instanceof Error ? error.message : "Model tool call arguments are invalid.",
            retryable: false,
            requestDispatched: true,
            rawUsage,
        });
    }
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
            requestDispatched: true,
            rawUsage,
        });
    }

    return {
        endpointId: endpoint.id,
        modelName: endpoint.modelName,
        text,
        reasoningText,
        toolCalls: finishReason === "tool_calls" ? finalizeToolCallsSafely(toolAcc, rawUsage) : [],
        finishReason,
        usage: normalizeModelUsage(rawUsage, endpoint.pricingPerMillion),
        attempts,
    };
}

type AttemptSettlementFn = Awaited<ReturnType<NonNullable<ModelCompletionRequest["trackAttempt"]>>>;

async function settleAttemptWithRetry(
    settle: AttemptSettlementFn | undefined,
    result: ModelCompletionResult | null,
    error?: unknown,
    dispatched = true,
): Promise<void> {
    if (!settle) return;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
            await settle(result, error, dispatched);
            return;
        } catch (persistError) {
            if (attempt === 3) throw persistError;
            await new Promise((resolve) => setTimeout(resolve, attempt * 100));
        }
    }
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
    private readonly sleep?: (ms: number) => Promise<void>;

    constructor(
        profile: ModelProfile,
        adapter: ModelProviderAdapter,
        options?: ModelGatewayOptions,
    ) {
        this.profile = profile;
        this.adapter = adapter;
        this.maxRetries = options?.maxRetries ?? 3;
        this.baseDelayMs = options?.baseDelayMs ?? 1000;
        this.sleep = options?.sleep;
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
        signal?.throwIfAborted();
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
                        details: { reason: "MODEL_CONTEXT_LIMIT" },
                    });
                    continue;
                }
                return await this.runWithRetry(endpoint, request, signal);
            } catch (error) {
                signal?.throwIfAborted();
                lastError = error;
                if (error instanceof AppError || error instanceof SettlementPersistError)
                    throw error;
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
            if (signal?.aborted) {
                await settle?.(null, signal.reason, false);
                signal.throwIfAborted();
            }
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
                const dispatched =
                    (error as { requestDispatched?: boolean } | null)?.requestDispatched !== false;
                let failureResult: ModelCompletionResult | null = null;
                if (error instanceof ProviderRequestError && error.rawUsage) {
                    const usage = normalizeModelUsage(error.rawUsage, endpoint.pricingPerMillion);
                    if (usage.usage_source === "reported") {
                        failureResult = {
                            endpointId: endpoint.id,
                            modelName: endpoint.modelName,
                            text: "",
                            reasoningText: "",
                            toolCalls: [],
                            finishReason: "length",
                            usage,
                            attempts: attempt,
                        };
                    }
                }
                try {
                    await settleAttemptWithRetry(settle, failureResult, error, dispatched);
                } catch {
                    // Orphan in-flight rows are closed by the operation terminal sweeper.
                }
                const canRetry =
                    error instanceof ProviderRequestError &&
                    error.retryable &&
                    !streamed &&
                    !signal?.aborted &&
                    attempt <= this.maxRetries;
                if (!canRetry) {
                    signal?.throwIfAborted();
                    throw error;
                }
                const delayMs = error.retryAfterMs ?? this.baseDelayMs * 2 ** (attempt - 1);
                if (this.sleep) await this.sleep(delayMs);
                else
                    await sleepFor(delayMs, undefined, { signal }).catch((error: unknown) => {
                        signal?.throwIfAborted();
                        throw error;
                    });
                continue;
            }
            try {
                await settleAttemptWithRetry(settle, completion, undefined, true);
            } catch {
                throw new SettlementPersistError();
            }
            signal?.throwIfAborted();
            return completion;
        }
    }
}
