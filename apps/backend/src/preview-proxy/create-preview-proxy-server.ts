import type { Logger } from "pino";
import type { ReadinessProbe } from "../infrastructure/readiness.js";
import { createBaseServer, type AppServer } from "../api/create-base-server.js";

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

export function createPreviewProxyServer(options: {
    logger: Logger;
    probes: readonly ReadinessProbe[];
}): AppServer {
    return createBaseServer({
        service: "preview-proxy",
        logger: options.logger,
        probes: options.probes,
    });
}
