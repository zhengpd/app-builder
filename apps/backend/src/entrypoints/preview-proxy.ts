import { loadBackendEnv } from "../config/env.js";
import { createLogger } from "../infrastructure/logger.js";
import { createPostgresProbe, createRedisProbe } from "../infrastructure/readiness.js";
import { createPreviewProxyServer } from "../preview-proxy/create-preview-proxy-server.js";
import { runServer } from "./run-server.js";

const env = loadBackendEnv();
const logger = createLogger("preview-proxy");
const app = createPreviewProxyServer({
    logger,
    probes: [createPostgresProbe(env.DATABASE_URL), createRedisProbe(env.REDIS_URL)],
});

runServer(logger, app, env.AB_PREVIEW_PROXY_PORT);
