import { loadBackendEnv } from "../config/env.js";
import { createLogger } from "../infrastructure/logger.js";
import { createDatabaseClient } from "../infrastructure/db/client.js";
import {
    createPostgresProbe,
    createRedisProbe,
    createStorageProbe,
} from "../infrastructure/readiness.js";
import { createSandboxProvider } from "../infrastructure/sandbox/create-sandbox-provider.js";
import {
    createWorkerHealthServer,
    startWorkerRuntime,
} from "../orchestration/create-worker-runtime.js";
import { executeAgentOperation } from "../orchestration/operation-runner.js";
import { executeRestoreOperation } from "../orchestration/restore-runner.js";
import { runServer } from "./run-server.js";

const env = loadBackendEnv();
const logger = createLogger("worker");
const dbClient = createDatabaseClient(env.DATABASE_URL);
const sandboxProvider = createSandboxProvider(env);

const runtime = await startWorkerRuntime({
    env,
    db: dbClient.db,
    logger,
    onExecuteOperation: (payload) =>
        executeAgentOperation({ env, db: dbClient.db, logger, sandboxProvider }, payload),
    onExecuteRestore: (payload) =>
        executeRestoreOperation({ env, db: dbClient.db, logger, sandboxProvider }, payload),
});

const app = createWorkerHealthServer({
    logger,
    probes: [
        createPostgresProbe(env.DATABASE_URL),
        createRedisProbe(env.REDIS_URL),
        createStorageProbe(env.AB_DATA_ROOT),
    ],
});

app.addHook("onClose", async () => {
    await runtime.close();
    await dbClient.close();
});

runServer(logger, app, env.AB_WORKER_HEALTH_PORT);
