import type { Logger } from "pino";
import type { ReadinessProbe } from "../infrastructure/readiness.js";
import { createBaseServer, type AppServer } from "./create-base-server.js";
import type { ApiDependencies } from "./http-helpers.js";
import { registerSessionRoutes } from "./routes/session-routes.js";
import { registerProjectRoutes } from "./routes/project-routes.js";
import { registerAssetRoutes } from "./routes/asset-routes.js";
import { registerOperationRoutes } from "./routes/operation-routes.js";
import { registerSseRoutes } from "./routes/sse-routes.js";
import { registerSharingRoutes } from "./routes/sharing-routes.js";

export function createApiServer(options: {
    logger: Logger;
    probes: readonly ReadinessProbe[];
    deps?: ApiDependencies;
}): AppServer {
    const app = createBaseServer({
        service: "api",
        logger: options.logger,
        probes: options.probes,
    });

    if (options.deps) {
        registerSessionRoutes(app, options.deps);
        registerProjectRoutes(app, options.deps);
        registerAssetRoutes(app, options.deps);
        registerOperationRoutes(app, options.deps);
        registerSseRoutes(app, options.deps);
        registerSharingRoutes(app, options.deps);
    }

    return app;
}
