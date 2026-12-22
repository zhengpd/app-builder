import { loadBackendEnv } from "../config/env.js";
import { createLogger } from "../infrastructure/logger.js";
import { createDatabaseClient } from "../infrastructure/db/client.js";
import { createRedisRateLimiter } from "../infrastructure/rate-limiter.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";
import {
    createPostgresProbe,
    createRedisProbe,
    createStorageProbe,
} from "../infrastructure/readiness.js";
import { createApiServer } from "../api/create-api-server.js";
import { runServer } from "./run-server.js";

const env = loadBackendEnv();
const logger = createLogger("api");
const dbClient = createDatabaseClient(env.DATABASE_URL);
const rateLimiter = createRedisRateLimiter(env.REDIS_URL);
const objectStore = createLocalObjectStore(env.AB_DATA_ROOT);

const app = createApiServer({
    logger,
    probes: [
        createPostgresProbe(env.DATABASE_URL),
        createRedisProbe(env.REDIS_URL),
        createStorageProbe(env.AB_DATA_ROOT),
    ],
    deps: { env, db: dbClient.db, rateLimiter, objectStore },
});

app.addHook("onClose", async () => {
    await rateLimiter.close();
    await dbClient.close();
});

runServer(logger, app, env.AB_API_PORT);
