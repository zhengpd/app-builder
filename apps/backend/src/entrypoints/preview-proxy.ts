import { loadBackendEnv } from "../config/env.js";
import { createDatabaseClient } from "../infrastructure/db/client.js";
import { createLogger } from "../infrastructure/logger.js";
import { createPostgresProbe, createRedisProbe } from "../infrastructure/readiness.js";
import { createSandboxProvider } from "../infrastructure/sandbox/create-sandbox-provider.js";
import { createPreviewProxyServer } from "../preview-proxy/create-preview-proxy-server.js";
import { PreviewRuntimeManager } from "../preview-proxy/preview-runtime-manager.js";
import { runServer } from "./run-server.js";

const env = loadBackendEnv();
const logger = createLogger("preview-proxy");
const dbClient = createDatabaseClient(env.DATABASE_URL);
const sandboxProvider = createSandboxProvider(env);
const runtimeManager = new PreviewRuntimeManager({
    env,
    db: dbClient.db,
    sandboxProvider,
    logger,
});

const app = createPreviewProxyServer({
    logger,
    probes: [createPostgresProbe(env.DATABASE_URL), createRedisProbe(env.REDIS_URL)],
    securityHeaders: {
        appOrigin: env.AB_APP_ORIGIN,
        allowLocalhost: env.NODE_ENV !== "production",
    },
    deps: {
        env,
        db: dbClient.db,
        runtimeManager,
        redisUrl: env.REDIS_URL,
    },
});

app.addHook("onClose", async () => {
    await dbClient.close();
});

runServer(logger, app, env.AB_PREVIEW_PROXY_PORT);
