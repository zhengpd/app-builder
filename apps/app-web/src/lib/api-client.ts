import {
    apiErrorEnvelopeSchema,
    sseEventSchema,
    type ApiErrorCode,
    type ApiMeta,
    type SseEvent,
} from "@app-builder/contracts";

export interface ResponseSchema<T> {
    parse(input: unknown): T;
}

export class ApiClientError extends Error {
    readonly status: number;
    readonly code: ApiErrorCode;
    readonly retryable: boolean;
    readonly retryAfterMs?: number;
    readonly traceId?: string;
    readonly details?: Record<string, unknown>;

    constructor(params: {
        status: number;
        code: ApiErrorCode;
        message: string;
        retryable?: boolean;
        retryAfterMs?: number;
        traceId?: string;
        details?: Record<string, unknown>;
    }) {
        super(params.message);
        this.name = "ApiClientError";
        this.status = params.status;
        this.code = params.code;
        this.retryable = params.retryable ?? false;
        this.retryAfterMs = params.retryAfterMs;
        this.traceId = params.traceId;
        this.details = params.details;
    }
}

export interface ApiRequestOptions<T> {
    method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    body?: unknown;
    headers?: Record<string, string>;
    idempotencyKey?: string;
    signal?: AbortSignal;
    schema?: ResponseSchema<T>;
}

export interface ApiResponse<T> {
    data: T;
    meta?: ApiMeta;
}

function buildRequestHeaders(options: ApiRequestOptions<unknown>): Headers {
    const headers = new Headers(options.headers);
    headers.set("Accept", "application/json");
    if (options.body !== undefined) {
        headers.set("Content-Type", "application/json");
    }
    if (options.idempotencyKey) {
        headers.set("Idempotency-Key", options.idempotencyKey);
    }
    return headers;
}

async function parseErrorResponse(response: Response): Promise<ApiClientError> {
    let raw: unknown;
    try {
        raw = await response.json();
    } catch {
        return new ApiClientError({
            status: response.status,
            code: "INTERNAL_ERROR",
            message: response.statusText || "Request failed",
            retryable: response.status >= 500,
        });
    }

    const parsed = apiErrorEnvelopeSchema.safeParse(raw);
    if (parsed.success) {
        const err = parsed.data.error;
        return new ApiClientError({
            status: response.status,
            code: err.code,
            message: err.message,
            retryable: err.retryable,
            retryAfterMs: err.retryAfterMs,
            traceId: err.traceId,
            details: err.details,
        });
    }

    return new ApiClientError({
        status: response.status,
        code: "INTERNAL_ERROR",
        message: response.statusText || "Unexpected error response",
        retryable: response.status >= 500,
    });
}

export async function apiRequest<T>(
    path: string,
    options: ApiRequestOptions<T> = {},
): Promise<ApiResponse<T>> {
    const response = await fetch(path, {
        method: options.method ?? "GET",
        credentials: "include",
        headers: buildRequestHeaders(options),
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: options.signal,
    });

    if (!response.ok) {
        throw await parseErrorResponse(response);
    }

    const payload = (await response.json()) as { data: unknown; meta?: ApiMeta };
    const data = options.schema ? options.schema.parse(payload.data) : (payload.data as T);
    return { data, meta: payload.meta };
}

export type SseConnectionState = "connecting" | "open" | "reconnecting" | "closed";

export interface SubscribeProjectEventsOptions {
    projectId: string;
    initialLastEventId?: string;
    onEvent: (event: SseEvent) => void;
    onSnapshotRequired?: (reason: string) => void;
    onStateChange?: (state: SseConnectionState) => void;
    maxSeenEvents?: number;
}

function getEventDedupKey(event: SseEvent, frameId?: string): string {
    if (event.eventCursor) {
        return event.eventCursor;
    }
    if (frameId) {
        return frameId;
    }
    if (event.type === "media_job.updated") {
        return `${event.type}:${event.jobId}:${event.status}:${event.timestamp}`;
    }
    return `${event.type}:${event.timestamp}`;
}

function parseSseBlock(block: string): { id?: string; data: string } | null {
    const lines = block.split("\n");
    let id: string | undefined;
    const dataLines: string[] = [];

    for (const line of lines) {
        if (line.startsWith("id:")) {
            id = line.slice(3).trim();
        } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
        }
    }

    if (dataLines.length === 0) {
        return null;
    }
    return { id, data: dataLines.join("\n") };
}

function recordSeenKey(seen: Set<string>, key: string, maxSize: number): boolean {
    if (seen.has(key)) {
        return false;
    }
    seen.add(key);
    if (seen.size > maxSize) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) {
            seen.delete(oldest);
        }
    }
    return true;
}

async function consumeEventStream(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    onFrame: (frame: { id?: string; data: string }) => void,
): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
        const { value, done } = await reader.read();
        if (done) {
            break;
        }
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
            const parsed = parseSseBlock(block);
            if (parsed) {
                onFrame(parsed);
            }
        }
    }
}

interface SseStreamContext {
    options: SubscribeProjectEventsOptions;
    controller: AbortController;
    seen: Set<string>;
    maxSeen: number;
    lastEventId?: string;
    closed: boolean;
    reconnectTimer: ReturnType<typeof setTimeout> | null;
}

function dispatchSseFrame(ctx: SseStreamContext, frame: { id?: string; data: string }): void {
    if (frame.id) {
        ctx.lastEventId = frame.id;
    }
    let raw: unknown;
    try {
        raw = JSON.parse(frame.data);
    } catch {
        return;
    }
    const parsed = sseEventSchema.safeParse(raw);
    if (!parsed.success) {
        console.warn("[sse] dropped invalid frame", parsed.error.issues, raw);
        return;
    }
    const event = parsed.data;
    if (event.eventCursor) {
        ctx.lastEventId = event.eventCursor;
    }
    if (event.type === "stream.snapshot_required") {
        ctx.options.onSnapshotRequired?.(event.reason);
        return;
    }
    const dedupKey = getEventDedupKey(event, frame.id);
    if (recordSeenKey(ctx.seen, dedupKey, ctx.maxSeen)) {
        ctx.options.onEvent(event);
    }
}

async function connectSseLoop(ctx: SseStreamContext, attempt: number): Promise<void> {
    if (ctx.closed) {
        return;
    }
    ctx.options.onStateChange?.(attempt === 0 ? "connecting" : "reconnecting");
    const headers: Record<string, string> = { Accept: "text/event-stream" };
    if (ctx.lastEventId) {
        headers["Last-Event-ID"] = ctx.lastEventId;
    }
    try {
        const url = `/api/v1/projects/${encodeURIComponent(ctx.options.projectId)}/events`;
        const response = await fetch(url, {
            method: "GET",
            credentials: "include",
            headers,
            signal: ctx.controller.signal,
        });
        if (!response.ok || !response.body) {
            if (response.status === 401 || response.status === 403 || response.status === 404) {
                ctx.closed = true;
                ctx.options.onStateChange?.("closed");
                return;
            }
            throw new Error(`SSE HTTP ${response.status}`);
        }
        ctx.options.onStateChange?.("open");
        await consumeEventStream(response.body.getReader(), (frame) =>
            dispatchSseFrame(ctx, frame),
        );
    } catch {
        if (ctx.closed) {
            return;
        }
    }
    if (!ctx.closed) {
        const delayMs = Math.min(1000 * 2 ** attempt, 15000);
        ctx.options.onStateChange?.("reconnecting");
        ctx.reconnectTimer = setTimeout(() => {
            void connectSseLoop(ctx, attempt + 1);
        }, delayMs);
    }
}

export function subscribeProjectEvents(options: SubscribeProjectEventsOptions): () => void {
    const ctx: SseStreamContext = {
        options,
        controller: new AbortController(),
        seen: new Set<string>(),
        maxSeen: options.maxSeenEvents ?? 500,
        lastEventId: options.initialLastEventId,
        closed: false,
        reconnectTimer: null,
    };

    void connectSseLoop(ctx, 0);

    return () => {
        ctx.closed = true;
        if (ctx.reconnectTimer !== null) {
            clearTimeout(ctx.reconnectTimer);
        }
        ctx.controller.abort();
        options.onStateChange?.("closed");
    };
}
