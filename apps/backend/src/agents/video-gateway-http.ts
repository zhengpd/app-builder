import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { detectAllowedVideoMime } from "../infrastructure/crypto.js";
import { ProviderRequestError } from "./model-gateway.js";
import type {
    VideoEndpointConfig,
    VideoSubmitRequest,
    VideoTaskRemoteStatus,
} from "./video-gateway.js";

const PRE_DISPATCH_CODES = new Set([
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "EHOSTUNREACH",
    "ERR_INVALID_URL",
]);

export function isPreDispatchError(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const direct = (error as { code?: unknown }).code;
    if (typeof direct === "string" && PRE_DISPATCH_CODES.has(direct)) return true;
    const cause = (error as { cause?: { code?: unknown } }).cause?.code;
    return typeof cause === "string" && PRE_DISPATCH_CODES.has(cause);
}

function isPrivateIpv4(ip: string): boolean {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        return true;
    }
    const [a, b] = parts;
    return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b! >= 64 && b! <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b! >= 16 && b! <= 31) ||
        (a === 192 && b === 168) ||
        a! >= 224
    );
}

function extractMappedIpv4FromHex(cleanIpv6: string): string | null {
    const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(cleanIpv6);
    if (dotted) return dotted[1]!;
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(cleanIpv6);
    if (!hex) return null;
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateOrLoopbackHost(host: string): boolean {
    const clean = host.replace(/^\[|\]$/g, "").toLowerCase();
    if (
        !clean ||
        clean === "localhost" ||
        clean.endsWith(".localhost") ||
        clean.endsWith(".local")
    ) {
        return true;
    }
    const family = isIP(clean);
    if (family === 4) return isPrivateIpv4(clean);
    if (family === 6) {
        const mapped = extractMappedIpv4FromHex(clean);
        if (mapped) return isPrivateIpv4(mapped);
        if (clean === "::1" || clean === "::") return true;
        const firstGroup = parseInt(clean.split(":")[0] || "0", 16);
        // fc00::/7 unique local, fe80::/10 link-local, ff00::/8 multicast
        return (
            (firstGroup & 0xfe00) === 0xfc00 ||
            (firstGroup & 0xffc0) === 0xfe80 ||
            (firstGroup & 0xff00) === 0xff00
        );
    }
    return !clean.includes(".");
}

export function assertSafeVideoDownloadUrl(rawUrl: string): URL {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new ProviderRequestError({
            message: "Invalid upstream video download URL.",
            retryable: false,
            operationErrorCode: "VIDEO_GENERATION_FAILED",
            requestDispatched: true,
        });
    }
    const invalidPort = parsed.port !== "" && parsed.port !== "443";
    if (parsed.protocol !== "https:" || invalidPort || isPrivateOrLoopbackHost(parsed.hostname)) {
        throw new ProviderRequestError({
            message: "Blocked unsafe video download URL.",
            retryable: false,
            operationErrorCode: "VIDEO_GENERATION_FAILED",
            requestDispatched: true,
        });
    }
    return parsed;
}

export async function assertSafeResolvedVideoUrl(
    rawUrl: string,
    dnsLookup: typeof lookup = lookup,
): Promise<URL> {
    const parsed = assertSafeVideoDownloadUrl(rawUrl);
    const cleanHost = parsed.hostname.replace(/^\[|\]$/g, "");
    if (isIP(cleanHost) !== 0) return parsed;
    const records = await dnsLookup(cleanHost, { all: true }).catch(() => []);
    if (records.length === 0 || records.some((rec) => isPrivateOrLoopbackHost(rec.address))) {
        throw new ProviderRequestError({
            message: "Blocked video download host resolving to non-public address.",
            retryable: false,
            operationErrorCode: "VIDEO_GENERATION_FAILED",
            requestDispatched: true,
        });
    }
    return parsed;
}

export function buildSeedanceSubmitBody(endpoint: VideoEndpointConfig, req: VideoSubmitRequest) {
    const content: Array<Record<string, unknown>> = [{ type: "text", text: req.prompt }];
    if (req.firstFrameImageDataUrl) {
        content.push({
            type: "image_url",
            image_url: { url: req.firstFrameImageDataUrl },
            role: "first_frame",
        });
    }
    return {
        model: endpoint.modelName,
        content,
        ratio: req.aspectRatio,
        resolution: req.resolution,
        duration: req.durationSec,
        output_format: req.outputFormat,
        generate_audio: req.generateAudio,
    };
}

export function mapSeedanceStatus(raw: unknown): VideoTaskRemoteStatus {
    if (raw === "queued" || raw === "pending") return "queued";
    if (raw === "running" || raw === "processing") return "running";
    if (raw === "succeeded" || raw === "completed") return "succeeded";
    if (raw === "expired") return "expired";
    return "failed";
}

export function extractSeedanceVideoUrl(payload: Record<string, unknown>): string | undefined {
    const content = payload.content as Record<string, unknown> | undefined;
    if (typeof content?.video_url === "string" && content.video_url.trim()) {
        return content.video_url.trim();
    }
    if (typeof payload.video_url === "string" && payload.video_url.trim()) {
        return payload.video_url.trim();
    }
    return undefined;
}

export function createSafetyLimitError(maxBytes: number): ProviderRequestError {
    return new ProviderRequestError({
        message: `Generated video exceeded the ${maxBytes}-byte safety fuse and was aborted.`,
        retryable: false,
        operationErrorCode: "VIDEO_RESULT_SAFETY_LIMIT_EXCEEDED",
        requestDispatched: true,
    });
}

export function validateVideoHeaderMagic(header: Buffer): void {
    if (!detectAllowedVideoMime(header)) {
        throw new ProviderRequestError({
            message: "Downloaded video failed MP4/WebM magic-byte validation.",
            retryable: false,
            operationErrorCode: "VIDEO_GENERATION_FAILED",
            requestDispatched: true,
        });
    }
}

export function createTimeoutSignal(timeoutMs: number, parent?: AbortSignal) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(parent?.reason);
    if (parent) {
        if (parent.aborted) controller.abort(parent.reason);
        else parent.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => {
        controller.abort(new Error(`Video provider request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    return {
        signal: controller.signal,
        cleanup: () => {
            clearTimeout(timer);
            parent?.removeEventListener("abort", onAbort);
        },
    };
}
