import { setTimeout as sleepFor } from "node:timers/promises";
import type { BackendEnv } from "../config/env.js";
import { detectAllowedImageMime } from "../infrastructure/crypto.js";
import { ProviderRequestError } from "./model-gateway.js";

export type ImageProviderKind = "volcengine_seedream" | "mock";

export interface ImageEndpointConfig {
    readonly id: string;
    readonly provider: ImageProviderKind;
    readonly baseUrl: string;
    readonly apiKeyEnv: string;
    readonly modelName: string;
    readonly defaultSize: string;
    readonly pricePerImageUsd: number;
    readonly timeoutMs: number;
}

export interface ImageGenerationResult {
    readonly endpointId: string;
    readonly provider: ImageProviderKind;
    readonly modelName: string;
    readonly data: Buffer;
    readonly mimeType: string;
    readonly size?: string;
    readonly generatedImages: number;
    readonly costUsd: number;
    readonly providerRequestId?: string;
    readonly rawUsage?: Record<string, unknown>;
}

export type ImageAttemptSettlement = (
    result: ImageGenerationResult | null,
    error?: unknown,
    dispatched?: boolean,
) => Promise<void>;

export type ImageAttemptTracker = (
    endpoint: ImageEndpointConfig,
    reservedCostUsd: number,
) => Promise<ImageAttemptSettlement>;

export interface ImageGenerationRequest {
    readonly prompt: string;
    readonly size?: string;
    readonly outputFormat?: "png" | "jpeg";
    readonly watermark?: boolean;
    readonly trackAttempt?: ImageAttemptTracker;
}

export interface RawImageAdapterOutput {
    readonly data: Buffer;
    readonly mimeType: string;
    readonly size?: string;
    readonly generatedImages: number;
    readonly providerRequestId?: string;
    readonly rawUsage?: Record<string, unknown>;
}

export interface ImageGenerationAdapter {
    generateImage(
        endpoint: ImageEndpointConfig,
        request: ImageGenerationRequest,
        signal?: AbortSignal,
    ): Promise<RawImageAdapterOutput>;
}

const PRE_DISPATCH_NETWORK_CODES = new Set([
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "EHOSTUNREACH",
    "ERR_INVALID_URL",
]);

function isPreDispatchNetworkError(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const direct = (error as { code?: unknown }).code;
    if (typeof direct === "string" && PRE_DISPATCH_NETWORK_CODES.has(direct)) return true;
    const cause = (error as { cause?: { code?: unknown } }).cause?.code;
    return typeof cause === "string" && PRE_DISPATCH_NETWORK_CODES.has(cause);
}

const SETTLE_RETRY_DELAYS_MS = [100, 200, 400] as const;

async function persistImageSettlementWithRetry(
    settle: ImageAttemptSettlement | undefined,
    result: ImageGenerationResult,
): Promise<void> {
    if (!settle) return;
    let lastError: unknown;
    for (let attempt = 0; attempt <= SETTLE_RETRY_DELAYS_MS.length; attempt += 1) {
        try {
            await settle(result, undefined, true);
            return;
        } catch (error) {
            lastError = error;
            const delay = SETTLE_RETRY_DELAYS_MS[attempt];
            if (delay === undefined) throw lastError;
            await sleepFor(delay);
        }
    }
}

const MAX_GENERATED_IMAGE_BYTES = 10 * 1024 * 1024;

// Valid 1x1 blue PNG for offline / automated tests without external provider credentials.
const MOCK_PNG_BUFFER = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
);

function parseValidatedImageBuffer(rawBase64: unknown): { data: Buffer; mimeType: string } {
    if (typeof rawBase64 !== "string" || rawBase64.trim().length === 0) {
        throw new ProviderRequestError({
            message: "Image generation provider returned empty base64 image data.",
            retryable: false,
            operationErrorCode: "IMAGE_GENERATION_FAILED",
            requestDispatched: true,
        });
    }
    const data = Buffer.from(rawBase64, "base64");
    if (data.length === 0 || data.length > MAX_GENERATED_IMAGE_BYTES) {
        throw new ProviderRequestError({
            message: "Generated image size is empty or exceeds the 10 MB safety limit.",
            retryable: false,
            operationErrorCode: "IMAGE_GENERATION_FAILED",
            requestDispatched: true,
        });
    }
    const mimeType = detectAllowedImageMime(data);
    if (!mimeType) {
        throw new ProviderRequestError({
            message: "Generated image payload failed image magic-byte validation.",
            retryable: false,
            operationErrorCode: "IMAGE_GENERATION_FAILED",
            requestDispatched: true,
        });
    }
    return { data, mimeType };
}

function createTimedSignal(timeoutMs: number, external?: AbortSignal) {
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort(external?.reason);
    if (external) {
        if (external.aborted) {
            controller.abort(external.reason);
        } else {
            external.addEventListener("abort", onExternalAbort, { once: true });
        }
    }
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error(`Image generation timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    return {
        signal: controller.signal,
        isTimedOut: () => timedOut,
        cleanup: () => {
            clearTimeout(timer);
            external?.removeEventListener("abort", onExternalAbort);
        },
    };
}

function buildSeedreamError(statusCode: number, bodyText: string): ProviderRequestError {
    const snippet = bodyText.replace(/\s+/g, " ").trim().slice(0, 240);
    return new ProviderRequestError({
        message: `Volcengine Seedream image generation failed (HTTP ${statusCode}): ${snippet || "empty response"}`,
        statusCode,
        retryable: false,
        operationErrorCode: "IMAGE_GENERATION_FAILED",
        requestDispatched: true,
    });
}

function parseSeedreamPayload(
    payload: Record<string, unknown>,
    providerRequestId: string | undefined,
): RawImageAdapterOutput {
    const list = Array.isArray(payload.data) ? payload.data : [];
    const first = list[0] as Record<string, unknown> | undefined;
    const { data, mimeType } = parseValidatedImageBuffer(first?.b64_json);
    const rawUsage =
        payload.usage && typeof payload.usage === "object"
            ? (payload.usage as Record<string, unknown>)
            : undefined;
    const countRaw = rawUsage?.generated_images;
    const generatedImages =
        typeof countRaw === "number" && Number.isInteger(countRaw) && countRaw > 0 ? countRaw : 1;
    return {
        data,
        mimeType,
        size: typeof first?.size === "string" ? first.size : undefined,
        generatedImages,
        providerRequestId,
        rawUsage,
    };
}

export class VolcengineSeedreamAdapter implements ImageGenerationAdapter {
    private readonly resolveApiKey: (envVar: string) => string | undefined;
    private readonly fetchImpl: typeof fetch;

    constructor(options: {
        resolveApiKey: (envVar: string) => string | undefined;
        fetchImpl?: typeof fetch;
    }) {
        this.resolveApiKey = options.resolveApiKey;
        this.fetchImpl = options.fetchImpl ?? fetch;
    }

    async generateImage(
        endpoint: ImageEndpointConfig,
        request: ImageGenerationRequest,
        signal?: AbortSignal,
    ): Promise<RawImageAdapterOutput> {
        signal?.throwIfAborted();
        const apiKey = this.resolveApiKey(endpoint.apiKeyEnv)?.trim();
        if (!apiKey) {
            throw new ProviderRequestError({
                message: `Missing image generation API key (${endpoint.apiKeyEnv}).`,
                retryable: false,
                operationErrorCode: "IMAGE_GENERATION_UNCONFIGURED",
                requestDispatched: false,
            });
        }
        const url = `${endpoint.baseUrl.replace(/\/+$/, "")}/images/generations`;
        const body = {
            model: endpoint.modelName,
            prompt: request.prompt,
            size: request.size ?? endpoint.defaultSize,
            response_format: "b64_json",
            output_format: request.outputFormat ?? "png",
            watermark: request.watermark ?? false,
        };
        const timed = createTimedSignal(endpoint.timeoutMs, signal);
        try {
            const response = await this.fetchImpl(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${apiKey}`,
                },
                body: JSON.stringify(body),
                signal: timed.signal,
            });
            if (!response.ok) {
                const text = await response.text().catch(() => "");
                throw buildSeedreamError(response.status, text);
            }
            const json = (await response.json().catch(() => null)) as Record<
                string,
                unknown
            > | null;
            if (!json || typeof json !== "object") {
                throw new ProviderRequestError({
                    message: "Volcengine Seedream returned malformed JSON.",
                    retryable: false,
                    operationErrorCode: "IMAGE_GENERATION_FAILED",
                    requestDispatched: true,
                });
            }
            const reqId = response.headers.get("x-request-id") ?? undefined;
            return parseSeedreamPayload(json, reqId);
        } catch (error) {
            if (signal?.aborted) throw signal.reason ?? error;
            if (error instanceof ProviderRequestError) throw error;
            const preDispatch = !timed.isTimedOut() && isPreDispatchNetworkError(error);
            throw new ProviderRequestError({
                message: timed.isTimedOut()
                    ? `Volcengine Seedream image generation timed out after ${endpoint.timeoutMs}ms.`
                    : `Volcengine Seedream image generation request error: ${error instanceof Error ? error.message : String(error)}`,
                statusCode: timed.isTimedOut() ? 408 : undefined,
                retryable: false,
                operationErrorCode: "IMAGE_GENERATION_FAILED",
                requestDispatched: !preDispatch,
            });
        } finally {
            timed.cleanup();
        }
    }
}

export class MockImageAdapter implements ImageGenerationAdapter {
    private readonly handler?: (
        endpoint: ImageEndpointConfig,
        request: ImageGenerationRequest,
        signal?: AbortSignal,
    ) => Promise<RawImageAdapterOutput>;

    constructor(
        handler?: (
            endpoint: ImageEndpointConfig,
            request: ImageGenerationRequest,
            signal?: AbortSignal,
        ) => Promise<RawImageAdapterOutput>,
    ) {
        this.handler = handler;
    }

    async generateImage(
        endpoint: ImageEndpointConfig,
        request: ImageGenerationRequest,
        signal?: AbortSignal,
    ): Promise<RawImageAdapterOutput> {
        signal?.throwIfAborted();
        if (this.handler) {
            return this.handler(endpoint, request, signal);
        }
        return {
            data: Buffer.from(MOCK_PNG_BUFFER),
            mimeType: "image/png",
            size: request.size ?? endpoint.defaultSize,
            generatedImages: 1,
            providerRequestId: "mock-img-req",
            rawUsage: { generated_images: 1 },
        };
    }
}

export class ImageGateway {
    private readonly endpoint: ImageEndpointConfig | null;
    private readonly adapter: ImageGenerationAdapter | null;

    constructor(endpoint: ImageEndpointConfig | null, adapter: ImageGenerationAdapter | null) {
        this.endpoint = endpoint;
        this.adapter = adapter;
    }

    isConfigured(): boolean {
        return this.endpoint !== null && this.adapter !== null;
    }

    getEndpoint(): ImageEndpointConfig | null {
        return this.endpoint;
    }

    async generate(
        request: ImageGenerationRequest,
        signal?: AbortSignal,
    ): Promise<ImageGenerationResult> {
        if (!this.endpoint || !this.adapter) {
            throw new ProviderRequestError({
                retryable: false,
                requestDispatched: false,
                operationErrorCode: "IMAGE_GENERATION_UNCONFIGURED",
                message:
                    "Image generation is not configured. Configure AB_IMAGE_PROVIDER and provider credentials.",
            });
        }
        signal?.throwIfAborted();
        const endpoint = this.endpoint;
        const settle = request.trackAttempt
            ? await request.trackAttempt(endpoint, endpoint.pricePerImageUsd)
            : undefined;
        if (signal?.aborted) {
            await settle?.(null, signal.reason, false).catch(() => {});
            signal.throwIfAborted();
        }
        let raw: RawImageAdapterOutput;
        try {
            raw = await this.adapter.generateImage(endpoint, request, signal);
        } catch (error) {
            const wasDispatched =
                error instanceof ProviderRequestError && error.requestDispatched !== undefined
                    ? error.requestDispatched
                    : true;
            await settle?.(null, error, wasDispatched).catch(() => {});
            throw error;
        }
        const result: ImageGenerationResult = {
            endpointId: endpoint.id,
            provider: endpoint.provider,
            modelName: endpoint.modelName,
            data: raw.data,
            mimeType: raw.mimeType,
            size: raw.size,
            generatedImages: raw.generatedImages,
            costUsd: Number((raw.generatedImages * endpoint.pricePerImageUsd).toFixed(8)),
            providerRequestId: raw.providerRequestId,
            rawUsage: raw.rawUsage,
        };
        await persistImageSettlementWithRetry(settle, result);
        return result;
    }
}

export function createDefaultImageGateway(env: BackendEnv): ImageGateway {
    if (env.AB_IMAGE_PROVIDER === "none") {
        return new ImageGateway(null, null);
    }
    if (env.AB_IMAGE_PROVIDER === "mock") {
        const endpoint: ImageEndpointConfig = {
            id: "mock-image",
            provider: "mock",
            baseUrl: "http://mock.local",
            apiKeyEnv: "MOCK_IMAGE_KEY",
            modelName: "mock-seedream",
            defaultSize: env.AB_IMAGE_DEFAULT_SIZE,
            pricePerImageUsd: env.AB_IMAGE_PRICE_USD,
            timeoutMs: env.AB_IMAGE_TIMEOUT_MS,
        };
        return new ImageGateway(endpoint, new MockImageAdapter());
    }
    const apiKey = env.VOLCENGINE_ARK_API_KEY.trim();
    if (!apiKey) {
        return new ImageGateway(null, null);
    }
    const endpoint: ImageEndpointConfig = {
        id: "volcengine-seedream",
        provider: "volcengine_seedream",
        baseUrl: env.AB_IMAGE_BASE_URL,
        apiKeyEnv: "VOLCENGINE_ARK_API_KEY",
        modelName: env.AB_IMAGE_MODEL,
        defaultSize: env.AB_IMAGE_DEFAULT_SIZE,
        pricePerImageUsd: env.AB_IMAGE_PRICE_USD,
        timeoutMs: env.AB_IMAGE_TIMEOUT_MS,
    };
    const adapter = new VolcengineSeedreamAdapter({
        resolveApiKey: (envVar) => (envVar === "VOLCENGINE_ARK_API_KEY" ? apiKey : undefined),
    });
    return new ImageGateway(endpoint, adapter);
}
