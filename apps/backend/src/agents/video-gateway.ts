import type { lookup } from "node:dns/promises";
import { Readable } from "node:stream";
import type { VideoAspectRatio, VideoResolution } from "@app-builder/contracts";
import type { BackendEnv } from "../config/env.js";
import type { ObjectStore, StreamPutResult } from "../infrastructure/storage/local-object-store.js";
import { ProviderRequestError } from "./model-gateway.js";
import {
    assertSafeResolvedVideoUrl,
    assertSafeVideoDownloadUrl,
    buildSeedanceSubmitBody,
    createSafetyLimitError,
    createTimeoutSignal,
    extractSeedanceVideoUrl,
    isPreDispatchError,
    mapSeedanceStatus,
    validateVideoHeaderMagic,
} from "./video-gateway-http.js";

export { assertSafeResolvedVideoUrl, assertSafeVideoDownloadUrl };

export type VideoProviderKind = "volcengine_seedance" | "mock";
export type VideoTaskRemoteStatus = "queued" | "running" | "succeeded" | "failed" | "expired";

export interface VideoEndpointConfig {
    readonly id: string;
    readonly provider: VideoProviderKind;
    readonly baseUrl: string;
    readonly apiKeyEnv: string;
    readonly modelName: string;
    readonly pricePerJobUsd: number;
    readonly safetyMaxBytes: number;
    readonly softWarnBytes: number;
    readonly pollIntervalMs: number;
    readonly maxWaitMs: number;
}

export interface VideoSubmitRequest {
    readonly prompt: string;
    readonly durationSec: number;
    readonly resolution: VideoResolution;
    readonly aspectRatio: VideoAspectRatio;
    readonly outputFormat: "mp4";
    readonly generateAudio: boolean;
    readonly firstFrameImageDataUrl?: string;
}

export interface VideoSubmitResult {
    readonly providerTaskId: string;
    readonly providerRequestId?: string;
}

export interface VideoPollResult {
    readonly status: VideoTaskRemoteStatus;
    readonly videoUrl?: string;
    readonly lastFrameUrl?: string;
    readonly errorMessage?: string;
    readonly rawUsage?: Record<string, unknown>;
}

export interface VideoGenerationAdapter {
    submitTask(
        endpoint: VideoEndpointConfig,
        request: VideoSubmitRequest,
        signal?: AbortSignal,
    ): Promise<VideoSubmitResult>;
    pollTask(
        endpoint: VideoEndpointConfig,
        providerTaskId: string,
        signal?: AbortSignal,
    ): Promise<VideoPollResult>;
    cancelTask(
        endpoint: VideoEndpointConfig,
        providerTaskId: string,
        signal?: AbortSignal,
    ): Promise<void>;
    downloadVideoToStore(
        endpoint: VideoEndpointConfig,
        videoUrl: string,
        objectStore: ObjectStore,
        signal?: AbortSignal,
    ): Promise<StreamPutResult>;
}

const API_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;

export const MOCK_MP4_BUFFER = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32, 0x00, 0x00, 0x00, 0x08, 0x66, 0x72, 0x65, 0x65,
]);

async function parseSeedanceSubmitResponse(response: Response): Promise<VideoSubmitResult> {
    if (!response.ok) {
        const snippet = (await response.text().catch(() => "")).slice(0, 240);
        throw new ProviderRequestError({
            message: `Volcengine Seedance submit failed (HTTP ${response.status}): ${snippet}`,
            statusCode: response.status,
            retryable: false,
            operationErrorCode: "VIDEO_GENERATION_FAILED",
            requestDispatched: true,
        });
    }
    const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const taskId = typeof json?.id === "string" ? json.id.trim() : "";
    if (!taskId) {
        throw new ProviderRequestError({
            message: "Volcengine Seedance submit response missing task id.",
            retryable: false,
            operationErrorCode: "VIDEO_GENERATION_FAILED",
            requestDispatched: true,
        });
    }
    return {
        providerTaskId: taskId,
        providerRequestId: response.headers.get("x-request-id") ?? undefined,
    };
}

export class VolcengineSeedanceAdapter implements VideoGenerationAdapter {
    private readonly resolveApiKey: (envVar: string) => string | undefined;
    private readonly fetchImpl: typeof fetch;
    private readonly dnsLookup?: typeof lookup;

    constructor(options: {
        resolveApiKey: (envVar: string) => string | undefined;
        fetchImpl?: typeof fetch;
        dnsLookup?: typeof lookup;
    }) {
        this.resolveApiKey = options.resolveApiKey;
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.dnsLookup = options.dnsLookup;
    }

    private requireApiKey(endpoint: VideoEndpointConfig): string {
        const key = this.resolveApiKey(endpoint.apiKeyEnv)?.trim();
        if (!key) {
            throw new ProviderRequestError({
                message: `Missing video generation API key (${endpoint.apiKeyEnv}).`,
                retryable: false,
                operationErrorCode: "VIDEO_GENERATION_UNCONFIGURED",
                requestDispatched: false,
            });
        }
        return key;
    }

    async submitTask(
        endpoint: VideoEndpointConfig,
        request: VideoSubmitRequest,
        signal?: AbortSignal,
    ): Promise<VideoSubmitResult> {
        signal?.throwIfAborted();
        const apiKey = this.requireApiKey(endpoint);
        const url = `${endpoint.baseUrl.replace(/\/+$/, "")}/contents/generations/tasks`;
        const timed = createTimeoutSignal(API_TIMEOUT_MS, signal);
        try {
            const response = await this.fetchImpl(url, {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
                body: JSON.stringify(buildSeedanceSubmitBody(endpoint, request)),
                signal: timed.signal,
            });
            return await parseSeedanceSubmitResponse(response);
        } catch (error) {
            if (error instanceof ProviderRequestError) throw error;
            throw new ProviderRequestError({
                message: `Volcengine Seedance submit error: ${error instanceof Error ? error.message : String(error)}`,
                retryable: false,
                operationErrorCode: "VIDEO_GENERATION_FAILED",
                requestDispatched: !isPreDispatchError(error),
            });
        } finally {
            timed.cleanup();
        }
    }

    async pollTask(
        endpoint: VideoEndpointConfig,
        providerTaskId: string,
        signal?: AbortSignal,
    ): Promise<VideoPollResult> {
        const apiKey = this.requireApiKey(endpoint);
        const base = endpoint.baseUrl.replace(/\/+$/, "");
        const url = `${base}/contents/generations/tasks/${encodeURIComponent(providerTaskId)}`;
        const timed = createTimeoutSignal(API_TIMEOUT_MS, signal);
        try {
            const response = await this.fetchImpl(url, {
                method: "GET",
                headers: { Authorization: `Bearer ${apiKey}` },
                signal: timed.signal,
            });
            if (!response.ok) {
                const snippet = (await response.text().catch(() => "")).slice(0, 240);
                throw new ProviderRequestError({
                    message: `Volcengine Seedance poll failed (HTTP ${response.status}): ${snippet}`,
                    statusCode: response.status,
                    retryable: response.status >= 500 || response.status === 429,
                    operationErrorCode: "VIDEO_GENERATION_FAILED",
                    requestDispatched: true,
                });
            }
            const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
            const errorObj = json.error as Record<string, unknown> | undefined;
            const content = json.content as Record<string, unknown> | undefined;
            return {
                status: mapSeedanceStatus(json.status),
                videoUrl: extractSeedanceVideoUrl(json),
                lastFrameUrl:
                    typeof content?.last_frame_url === "string"
                        ? content.last_frame_url
                        : undefined,
                errorMessage: typeof errorObj?.message === "string" ? errorObj.message : undefined,
                rawUsage:
                    json.usage && typeof json.usage === "object"
                        ? (json.usage as Record<string, unknown>)
                        : undefined,
            };
        } finally {
            timed.cleanup();
        }
    }

    async cancelTask(
        endpoint: VideoEndpointConfig,
        providerTaskId: string,
        signal?: AbortSignal,
    ): Promise<void> {
        const apiKey = this.requireApiKey(endpoint);
        const base = endpoint.baseUrl.replace(/\/+$/, "");
        const url = `${base}/contents/generations/tasks/${encodeURIComponent(providerTaskId)}`;
        const timed = createTimeoutSignal(API_TIMEOUT_MS, signal);
        try {
            const response = await this.fetchImpl(url, {
                method: "DELETE",
                headers: { Authorization: `Bearer ${apiKey}` },
                signal: timed.signal,
            });
            if (!response.ok && response.status !== 404) {
                const snippet = (await response.text().catch(() => "")).slice(0, 240);
                throw new ProviderRequestError({
                    message: `Volcengine Seedance cancel failed (HTTP ${response.status}): ${snippet}`,
                    statusCode: response.status,
                    retryable: response.status >= 500,
                    operationErrorCode: "VIDEO_GENERATION_FAILED",
                    requestDispatched: true,
                });
            }
        } finally {
            timed.cleanup();
        }
    }

    async downloadVideoToStore(
        endpoint: VideoEndpointConfig,
        videoUrl: string,
        objectStore: ObjectStore,
        signal?: AbortSignal,
    ): Promise<StreamPutResult> {
        const safeUrl = await assertSafeResolvedVideoUrl(videoUrl, this.dnsLookup);
        const timed = createTimeoutSignal(DOWNLOAD_TIMEOUT_MS, signal);
        try {
            const response = await this.fetchImpl(safeUrl.toString(), {
                method: "GET",
                redirect: "error",
                signal: timed.signal,
            });
            if (!response.ok || !response.body) {
                throw new ProviderRequestError({
                    message: `Video download failed (HTTP ${response.status}).`,
                    statusCode: response.status,
                    retryable: response.status >= 500,
                    operationErrorCode: "VIDEO_GENERATION_FAILED",
                    requestDispatched: true,
                });
            }
            const contentLength = Number(response.headers.get("content-length") ?? "0");
            if (Number.isFinite(contentLength) && contentLength > endpoint.safetyMaxBytes) {
                throw createSafetyLimitError(endpoint.safetyMaxBytes);
            }
            if (!objectStore.putFromStream) {
                throw new Error("ObjectStore does not support streaming writes.");
            }
            return await objectStore.putFromStream(Readable.fromWeb(response.body as never), {
                prefix: "generated-videos",
                maxBytes: endpoint.safetyMaxBytes,
                onTooLargeError: () => createSafetyLimitError(endpoint.safetyMaxBytes),
                validateHeader: validateVideoHeaderMagic,
            });
        } finally {
            timed.cleanup();
        }
    }
}

export interface MockVideoAdapterHooks {
    readonly submit?: VideoGenerationAdapter["submitTask"];
    readonly poll?: VideoGenerationAdapter["pollTask"];
    readonly cancel?: VideoGenerationAdapter["cancelTask"];
    readonly videoBuffer?: Buffer;
}

export class MockVideoAdapter implements VideoGenerationAdapter {
    private readonly hooks: MockVideoAdapterHooks;
    private seq = 0;

    constructor(hooks: MockVideoAdapterHooks = {}) {
        this.hooks = hooks;
    }

    async submitTask(
        endpoint: VideoEndpointConfig,
        request: VideoSubmitRequest,
        signal?: AbortSignal,
    ): Promise<VideoSubmitResult> {
        signal?.throwIfAborted();
        if (this.hooks.submit) return this.hooks.submit(endpoint, request, signal);
        this.seq += 1;
        return {
            providerTaskId: `mock-cgt-${this.seq}`,
            providerRequestId: `mock-vid-req-${this.seq}`,
        };
    }

    async pollTask(
        endpoint: VideoEndpointConfig,
        providerTaskId: string,
        signal?: AbortSignal,
    ): Promise<VideoPollResult> {
        signal?.throwIfAborted();
        if (this.hooks.poll) return this.hooks.poll(endpoint, providerTaskId, signal);
        return {
            status: "succeeded",
            videoUrl: `https://mock-video.local/tasks/${providerTaskId}.mp4`,
            rawUsage: { completion_tokens: 0, duration_sec: 5 },
        };
    }

    async cancelTask(
        endpoint: VideoEndpointConfig,
        providerTaskId: string,
        signal?: AbortSignal,
    ): Promise<void> {
        signal?.throwIfAborted();
        if (this.hooks.cancel) return this.hooks.cancel(endpoint, providerTaskId, signal);
    }

    async downloadVideoToStore(
        endpoint: VideoEndpointConfig,
        _videoUrl: string,
        objectStore: ObjectStore,
        signal?: AbortSignal,
    ): Promise<StreamPutResult> {
        signal?.throwIfAborted();
        const data = this.hooks.videoBuffer ?? Buffer.from(MOCK_MP4_BUFFER);
        if (!objectStore.putFromStream)
            throw new Error("ObjectStore does not support streaming writes.");
        return objectStore.putFromStream(Readable.from([data]), {
            prefix: "generated-videos",
            maxBytes: endpoint.safetyMaxBytes,
            onTooLargeError: () => createSafetyLimitError(endpoint.safetyMaxBytes),
            validateHeader: validateVideoHeaderMagic,
        });
    }
}

export class VideoGateway {
    private readonly endpoint: VideoEndpointConfig | null;
    private readonly adapter: VideoGenerationAdapter | null;

    constructor(endpoint: VideoEndpointConfig | null, adapter: VideoGenerationAdapter | null) {
        this.endpoint = endpoint;
        this.adapter = adapter;
    }

    isConfigured(): boolean {
        return this.endpoint !== null && this.adapter !== null;
    }

    getEndpoint(): VideoEndpointConfig | null {
        return this.endpoint;
    }

    private requireReady(): { endpoint: VideoEndpointConfig; adapter: VideoGenerationAdapter } {
        if (!this.endpoint || !this.adapter) {
            throw new ProviderRequestError({
                retryable: false,
                requestDispatched: false,
                operationErrorCode: "VIDEO_GENERATION_UNCONFIGURED",
                message:
                    "Video generation is not configured. Set AB_VIDEO_PROVIDER and provider credentials.",
            });
        }
        return { endpoint: this.endpoint, adapter: this.adapter };
    }

    submitTask(request: VideoSubmitRequest, signal?: AbortSignal): Promise<VideoSubmitResult> {
        const { endpoint, adapter } = this.requireReady();
        return adapter.submitTask(endpoint, request, signal);
    }

    pollTask(providerTaskId: string, signal?: AbortSignal): Promise<VideoPollResult> {
        const { endpoint, adapter } = this.requireReady();
        return adapter.pollTask(endpoint, providerTaskId, signal);
    }

    cancelTask(providerTaskId: string, signal?: AbortSignal): Promise<void> {
        const { endpoint, adapter } = this.requireReady();
        return adapter.cancelTask(endpoint, providerTaskId, signal);
    }

    downloadToStore(
        videoUrl: string,
        objectStore: ObjectStore,
        signal?: AbortSignal,
    ): Promise<StreamPutResult> {
        const { endpoint, adapter } = this.requireReady();
        return adapter.downloadVideoToStore(endpoint, videoUrl, objectStore, signal);
    }
}

export function createDefaultVideoGateway(env: BackendEnv): VideoGateway {
    if (env.AB_VIDEO_PROVIDER === "none") return new VideoGateway(null, null);
    const baseConfig = {
        pricePerJobUsd: env.AB_VIDEO_PRICE_USD,
        safetyMaxBytes: env.AB_VIDEO_SAFETY_MAX_BYTES,
        softWarnBytes: env.AB_VIDEO_SOFT_WARN_BYTES,
        pollIntervalMs: env.AB_VIDEO_POLL_INTERVAL_MS,
        maxWaitMs: env.AB_VIDEO_MAX_WAIT_MS,
    };
    if (env.AB_VIDEO_PROVIDER === "mock") {
        return new VideoGateway(
            {
                id: "mock-video",
                provider: "mock",
                baseUrl: "https://mock.local",
                apiKeyEnv: "MOCK_VIDEO_KEY",
                modelName: env.AB_VIDEO_MODEL,
                ...baseConfig,
            },
            new MockVideoAdapter(),
        );
    }
    const apiKey = env.VOLCENGINE_ARK_API_KEY.trim();
    if (!apiKey) return new VideoGateway(null, null);
    return new VideoGateway(
        {
            id: "volcengine-seedance",
            provider: "volcengine_seedance",
            baseUrl: env.AB_VIDEO_BASE_URL,
            apiKeyEnv: "VOLCENGINE_ARK_API_KEY",
            modelName: env.AB_VIDEO_MODEL,
            ...baseConfig,
        },
        new VolcengineSeedanceAdapter({
            resolveApiKey: (envVar) => (envVar === "VOLCENGINE_ARK_API_KEY" ? apiKey : undefined),
        }),
    );
}
