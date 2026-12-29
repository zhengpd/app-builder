import { Redis } from "ioredis";
import { loadBackendEnv } from "../config/env.js";
import { createLogger } from "../infrastructure/logger.js";
import { createDatabaseClient } from "../infrastructure/db/client.js";
import {
    createPostgresProbe,
    createRedisProbe,
    createStorageProbe,
} from "../infrastructure/readiness.js";
import { createSandboxProvider } from "../infrastructure/sandbox/create-sandbox-provider.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";
import {
    processConversationSummaryJob,
    processThumbnailCaptureJob,
} from "../orchestration/background-jobs.js";
import { processMemoryExtractionJob } from "../orchestration/memory-extraction-job.js";
import {
    createWorkerHealthServer,
    startWorkerRuntime,
} from "../orchestration/create-worker-runtime.js";
import { executeAgentOperation } from "../orchestration/operation-runner.js";
import { executeRestoreOperation } from "../orchestration/restore-runner.js";
import { runOwnerEnvSqliteHandover } from "../orchestration/sqlite-handover-runner.js";
import { processVideoGenerationJob } from "../orchestration/video-job-runner.js";
import { PREVIEW_INVALIDATION_CHANNEL } from "../preview-proxy/create-preview-proxy-server.js";
import { runServer } from "./run-server.js";

const env = loadBackendEnv();
const logger = createLogger("worker");
const legacyBudgetOverrides = [
    "AB_PLAN_MAX_MODEL_TURNS",
    "AB_BUILD_MAX_MODEL_TURNS",
    "AB_REPAIR_MAX_MODEL_TURNS",
    "AB_RUN_MAX_MODEL_REQUESTS_BUILD",
    "AB_RUN_MAX_MODEL_REQUESTS_PLAN",
].filter((key) => process.env[key] !== undefined);
if (legacyBudgetOverrides.length) {
    logger.warn(
        { legacy_budget_keys: legacyBudgetOverrides },
        "Legacy model budget overrides apply only to runs with an old budget snapshot",
    );
}

const dbClient = createDatabaseClient(env.DATABASE_URL);
const sandboxProvider = createSandboxProvider(env);
const objectStore = createLocalObjectStore(env.AB_DATA_ROOT);
const redisPublisher = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2 });
redisPublisher.on("error", () => {});

async function publishPreviewInvalidation(
    projectPublicId: string,
    subdomainLabels: readonly string[],
): Promise<void> {
    await redisPublisher.publish(
        PREVIEW_INVALIDATION_CHANNEL,
        JSON.stringify({ projectPublicId, subdomainLabels }),
    );
}

const runtime = await startWorkerRuntime({
    env,
    db: dbClient.db,
    logger,
    onExecuteOperation: (payload) =>
        executeAgentOperation(
            {
                env,
                db: dbClient.db,
                logger,
                sandboxProvider,
                objectStore,
                onHandoverCommit: async (ctx) => {
                    await runOwnerEnvSqliteHandover(
                        {
                            env,
                            db: dbClient.db,
                            sandboxProvider,
                            logger,
                            publishPreviewInvalidation,
                        },
                        {
                            projectId: ctx.projectId,
                            projectPublicId: ctx.projectPublicId,
                            operationId: ctx.operationId,
                            commitVersion: async () => ({
                                versionId: ctx.versionId,
                                versionNumber: ctx.versionNumber,
                            }),
                        },
                    );
                },
            },
            payload,
        ),
    onExecuteRestore: (payload) =>
        executeRestoreOperation({ env, db: dbClient.db, logger, sandboxProvider }, payload),
    onUpdateConversationSummary: (payload) =>
        processConversationSummaryJob({ env, db: dbClient.db, logger }, payload),
    onCaptureThumbnail: (payload) =>
        processThumbnailCaptureJob({ env, db: dbClient.db, objectStore, logger }, payload),
    onProcessVideoJob: (payload) =>
        processVideoGenerationJob({ env, db: dbClient.db, objectStore, logger }, payload),
    onExtractMemory: async (payload) => {
        await processMemoryExtractionJob({ env, db: dbClient.db, logger }, payload);
    },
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
    await redisPublisher.quit();
    await dbClient.close();
});

runServer(logger, app, env.AB_WORKER_HEALTH_PORT);
