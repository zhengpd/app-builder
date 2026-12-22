import { loadBackendEnv } from "../config/env.js";
import { createLogger } from "../infrastructure/logger.js";
import {
    createPostgresProbe,
    createRedisProbe,
    createStorageProbe,
} from "../infrastructure/readiness.js";
import { createApiServer } from "../api/create-api-server.js";
import { runServer } from "./run-server.js";

const env = loadBackendEnv();
const logger = createLogger("api");
const app = createApiServer({
    logger,
    probes: [
        createPostgresProbe(env.DATABASE_URL),
        createRedisProbe(env.REDIS_URL),
        createStorageProbe(env.AB_DATA_ROOT),
    ],
});

runServer(logger, app, env.AB_API_PORT);
