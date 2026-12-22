import { loadBackendEnv } from "../config/env.js";
import { createLogger } from "../infrastructure/logger.js";
import {
    createPostgresProbe,
    createRedisProbe,
    createStorageProbe,
} from "../infrastructure/readiness.js";
import { createWorkerHealthServer } from "../orchestration/create-worker-runtime.js";
import { runServer } from "./run-server.js";

const env = loadBackendEnv();
const logger = createLogger("worker");
const app = createWorkerHealthServer({
    logger,
    probes: [
        createPostgresProbe(env.DATABASE_URL),
        createRedisProbe(env.REDIS_URL),
        createStorageProbe(env.AB_DATA_ROOT),
    ],
});

runServer(logger, app, env.AB_WORKER_HEALTH_PORT);
