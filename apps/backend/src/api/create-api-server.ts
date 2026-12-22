import type { Logger } from "pino";
import type { ReadinessProbe } from "../infrastructure/readiness.js";
import { createBaseServer, type AppServer } from "./create-base-server.js";

export function createApiServer(options: {
    logger: Logger;
    probes: readonly ReadinessProbe[];
}): AppServer {
    return createBaseServer({
        service: "api",
        logger: options.logger,
        probes: options.probes,
    });
}
