import type { Logger } from "pino";
import type { ReadinessProbe } from "../infrastructure/readiness.js";
import { createBaseServer, type AppServer } from "../api/create-base-server.js";

export function createWorkerHealthServer(options: {
    logger: Logger;
    probes: readonly ReadinessProbe[];
}): AppServer {
    return createBaseServer({
        service: "worker",
        logger: options.logger,
        probes: options.probes,
    });
}
