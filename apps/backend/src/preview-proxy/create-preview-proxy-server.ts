import type { Logger } from "pino";
import type { ReadinessProbe } from "../infrastructure/readiness.js";
import { createBaseServer, type AppServer } from "../api/create-base-server.js";
import { buildPreviewSecurityHeaders, type PreviewSecurityHeaderOptions } from "./preview-guard.js";

export {
    assertPreviewGeneration,
    buildPreviewSecurityHeaders,
    validatePreviewGeneration,
    validateVisualEditMessage,
    visualEditMessageSchema,
    type PreviewGenerationCheckInput,
    type PreviewGenerationCheckResult,
    type PreviewSecurityHeaderOptions,
    type PreviewSecurityHeaders,
    type ValidateVisualEditMessageInput,
    type ValidateVisualEditMessageResult,
    type VisualEditMessage,
} from "./preview-guard.js";

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function extractPreviewSubdomain(hostHeader: string, baseDomain: string): string | null {
    const hostname = hostHeader.split(":")[0]?.toLowerCase() ?? "";
    const suffix = `.${baseDomain.toLowerCase()}`;
    if (!hostname.endsWith(suffix)) {
        return null;
    }
    const label = hostname.slice(0, -suffix.length);
    return DNS_LABEL_RE.test(label) ? label : null;
}

export interface PreviewProxyServerOptions {
    logger: Logger;
    probes: readonly ReadinessProbe[];
    securityHeaders?: PreviewSecurityHeaderOptions;
}

export function createPreviewProxyServer(options: PreviewProxyServerOptions): AppServer {
    const app = createBaseServer({
        service: "preview-proxy",
        logger: options.logger,
        probes: options.probes,
    });

    if (options.securityHeaders) {
        const headers = buildPreviewSecurityHeaders(options.securityHeaders);
        app.addHook("onSend", async (request, reply, payload) => {
            if (!request.url.startsWith("/health/")) {
                for (const [name, value] of Object.entries(headers)) {
                    reply.header(name, value);
                }
            }
            return payload;
        });
    }

    return app;
}
