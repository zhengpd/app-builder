import type {
    ModelCompletionRequest,
    ModelEndpointConfig,
    ModelProviderAdapter,
    ModelStreamChunk,
    RawDeepSeekUsage,
    UnifiedMessage,
} from "./model-gateway.js";
import { ProviderRequestError } from "./model-gateway.js";

function isRetryableHttpStatus(status: number): boolean {
    return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function parseSseDataLine(line: string): Record<string, unknown> | "DONE" | null {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return null;
    const payload = trimmed.slice(5).trim();
    if (!payload) return null;
    if (payload === "[DONE]") return "DONE";
    return JSON.parse(payload) as Record<string, unknown>;
}

function* extractOpenAiChunks(payload: Record<string, unknown>): Generator<ModelStreamChunk> {
    if (payload.usage && typeof payload.usage === "object") {
        yield { type: "usage", usage: payload.usage as RawDeepSeekUsage };
    }
    const choices = payload.choices;
    if (!Array.isArray(choices) || choices.length === 0) return;
    const first = choices[0] as Record<string, unknown>;
    const delta = (first.delta ?? {}) as Record<string, unknown>;

    if (typeof delta.content === "string" && delta.content.length > 0) {
        yield { type: "text_delta", text: delta.content };
    }
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
        yield { type: "reasoning_delta", text: delta.reasoning_content };
    }
    if (Array.isArray(delta.tool_calls)) {
        for (const item of delta.tool_calls as Array<Record<string, unknown>>) {
            const fn = (item.function ?? {}) as Record<string, unknown>;
            yield {
                type: "tool_call_delta",
                index: typeof item.index === "number" ? item.index : 0,
                id: typeof item.id === "string" ? item.id : undefined,
                name: typeof fn.name === "string" ? fn.name : undefined,
                argumentsDelta: typeof fn.arguments === "string" ? fn.arguments : undefined,
            };
        }
    }
    if (typeof first.finish_reason === "string" && first.finish_reason.length > 0) {
        yield {
            type: "done",
            finishReason: first.finish_reason as
                | "stop"
                | "tool_calls"
                | "length"
                | "content_filter",
        };
    }
}

function serializeSingleMessage(message: UnifiedMessage): Record<string, unknown>[] {
    if (message.role === "tool") {
        const results = message.content.filter((p) => p.type === "tool_result");
        if (results.length > 0) {
            return results.map((part) => ({
                role: "tool",
                tool_call_id: part.callId,
                content: part.content,
            }));
        }
    }
    const textChunks: string[] = [];
    const toolCalls: Array<Record<string, unknown>> = [];
    let hasImage = false;
    for (const part of message.content) {
        if (part.type === "text") textChunks.push(part.text);
        else if (part.type === "file") textChunks.push(`[File: ${part.path}]\n${part.content}`);
        else if (part.type === "image") hasImage = true;
        else if (part.type === "tool_call") {
            toolCalls.push({
                id: part.callId,
                type: "function",
                function: { name: part.name, arguments: part.argumentsJson },
            });
        }
    }
    if (message.role === "assistant" && toolCalls.length > 0) {
        return [
            {
                role: "assistant",
                content: textChunks.length > 0 ? textChunks.join("\n") : null,
                tool_calls: toolCalls,
            },
        ];
    }
    if (hasImage && message.role === "user") {
        const parts = message.content.map((part) => {
            if (part.type === "text") return { type: "text", text: part.text };
            if (part.type === "image") {
                return { type: "image_url", image_url: { url: part.imageUrl } };
            }
            return { type: "text", text: JSON.stringify(part) };
        });
        return [{ role: message.role, content: parts }];
    }
    return [{ role: message.role, content: textChunks.join("\n") }];
}

export function buildOpenAiBody(
    endpoint: ModelEndpointConfig,
    request: ModelCompletionRequest,
): Record<string, unknown> {
    const body: Record<string, unknown> = {
        model: endpoint.modelName,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: request.maxOutputTokens ?? endpoint.maxOutputTokens,
        messages: request.messages.flatMap(serializeSingleMessage),
    };
    if (request.temperature !== undefined) {
        body.temperature = request.temperature;
    }
    if (request.tools && request.tools.length > 0) {
        body.tools = request.tools.map((tool) => ({
            type: "function",
            function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
            },
        }));
    }
    return body;
}

export function estimateOpenAiInputTokens(
    endpoint: ModelEndpointConfig,
    request: ModelCompletionRequest,
): number {
    let visionTokens = 0;
    const transport = buildOpenAiBody(endpoint, request);
    const messageBodies = transport.messages as Record<string, unknown>[];
    const measuredMessages = messageBodies.map((message) => {
        if (!Array.isArray(message.content)) return message;
        return {
            ...message,
            content: message.content.map((part: Record<string, unknown>) => {
                if (part.type !== "image_url") return part;
                // Vision tokenization is endpoint-specific and independent of base64 size.
                visionTokens += 2048;
                return { type: "image_url" };
            }),
        };
    });
    const serialized = JSON.stringify({ ...transport, messages: measuredMessages });
    const ascii = serialized.replace(/[^\x00-\x7f]/g, "");
    return Math.ceil(ascii.length / 3 + (serialized.length - ascii.length) * 1.5) + visionTokens;
}

async function isContextOverflow(response: Response): Promise<boolean> {
    if (response.status !== 400 && response.status !== 413) return false;
    const payload: unknown = await response.json().catch(() => null);
    if (!payload || typeof payload !== "object" || !("error" in payload)) return false;
    const error = payload.error;
    if (!error || typeof error !== "object") return false;
    return (
        ("code" in error && error.code === "context_length_exceeded") ||
        ("message" in error &&
            typeof error.message === "string" &&
            /maximum context length|context length exceeded/i.test(error.message))
    );
}

async function* readSseResponseStream(
    body: ReadableStream<Uint8Array>,
): AsyncIterable<ModelStreamChunk> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
                const parsed = parseSseDataLine(line);
                if (parsed === "DONE") return;
                if (parsed) yield* extractOpenAiChunks(parsed);
            }
        }
    } finally {
        reader.releaseLock();
    }
}

const PRE_CONNECT_ERROR_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);

function markFetchDispatch(error: unknown): void {
    if (!error || typeof error !== "object") return;
    const code =
        (error as { code?: unknown }).code ?? (error as { cause?: { code?: unknown } }).cause?.code;
    const dispatched = typeof code !== "string" || !PRE_CONNECT_ERROR_CODES.has(code);
    (error as { requestDispatched?: boolean }).requestDispatched = dispatched;
}

export class DeepSeekOpenAiCompatibleAdapter implements ModelProviderAdapter {
    private readonly fetchFn: typeof fetch;
    private readonly resolveApiKey: (envVar: string) => string | undefined;

    constructor(options?: {
        fetchFn?: typeof fetch;
        resolveApiKey?: (envVar: string) => string | undefined;
    }) {
        this.fetchFn = options?.fetchFn ?? globalThis.fetch;
        this.resolveApiKey = options?.resolveApiKey ?? ((envVar) => process.env[envVar]);
    }

    async *streamChat(
        endpoint: ModelEndpointConfig,
        request: ModelCompletionRequest,
        signal?: AbortSignal,
    ): AsyncIterable<ModelStreamChunk> {
        const apiKey = this.resolveApiKey(endpoint.apiKeyEnv);
        if (!apiKey) {
            throw new ProviderRequestError({
                message: `Missing API key in environment variable '${endpoint.apiKeyEnv}'.`,
                statusCode: 401,
                retryable: false,
                requestDispatched: false,
            });
        }
        const url = `${endpoint.baseUrl.replace(/\/$/, "")}/chat/completions`;
        let response: Awaited<ReturnType<typeof fetch>>;
        try {
            response = await this.fetchFn(url, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
                body: JSON.stringify(buildOpenAiBody(endpoint, request)),
                signal,
            });
        } catch (error) {
            markFetchDispatch(error);
            throw error;
        }
        if (!response.ok || !response.body) {
            const retryAfterSec = Number(response.headers.get("retry-after"));
            const contextOverflow = await isContextOverflow(response);
            throw new ProviderRequestError({
                message: `Upstream provider HTTP ${response.status}`,
                requestDispatched: true,
                contextOverflow,
                statusCode: response.status,
                retryable: isRetryableHttpStatus(response.status),
                retryAfterMs: Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : undefined,
            });
        }
        yield* readSseResponseStream(response.body);
    }
}

export type MockTurnHandler = (
    endpoint: ModelEndpointConfig,
    request: ModelCompletionRequest,
    attempt: number,
) => AsyncIterable<ModelStreamChunk> | readonly ModelStreamChunk[];

export class MockModelProviderAdapter implements ModelProviderAdapter {
    private readonly handler: MockTurnHandler;
    private callCount = 0;

    constructor(handler: MockTurnHandler) {
        this.handler = handler;
    }

    async *streamChat(
        endpoint: ModelEndpointConfig,
        request: ModelCompletionRequest,
    ): AsyncIterable<ModelStreamChunk> {
        this.callCount += 1;
        const result = this.handler(endpoint, request, this.callCount);
        if (Symbol.asyncIterator in result) {
            yield* result;
            return;
        }
        for (const chunk of result) {
            yield chunk;
        }
    }
}
