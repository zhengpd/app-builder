import { and, eq, inArray, isNull, lt } from "drizzle-orm";
import { Queue, Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import { nanoid } from "nanoid";
import type { Logger } from "pino";
import type { BackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import { outboxEvents, projectOperations, projects } from "../infrastructure/db/schema/index.js";
import { createOutboxDispatcher } from "../infrastructure/queue/outbox-dispatcher.js";
import type { ReadinessProbe } from "../infrastructure/readiness.js";
import { purgeExpiredOperationDetails } from "../domains/retention/retention-service.js";
import {
    recoverExpiredExecutions,
    recoverOrphanedRunningOperations,
} from "./expired-execution-recovery.js";
import { startWorkerHeartbeat } from "../infrastructure/diagnostics.js";
import { startOperationControlListener } from "./operation-control-listener.js";
import { createBaseServer, type AppServer } from "../api/create-base-server.js";
import type {
    ConversationSummaryJobPayload,
    ThumbnailCaptureJobPayload,
} from "./background-jobs.js";
import { recoverDueVideoJobs, type VideoJobPayload } from "./video-job-runner.js";
import { VIDEO_JOB_EVENT_TYPE } from "../domains/media/video-job-service.js";
import {
    MEMORY_EXTRACT_EVENT_TYPE,
    type MemoryExtractionJobPayload,
} from "./memory-extraction-job.js";
import { recoverExpiredBackgroundModelRequests } from "./background-model-ledger.js";

const OUTBOX_POLL_MS = 400;
const OUTBOX_BATCH_SIZE = 50;
const RECOVERY_SCAN_MS = 60_000;
const RECOVERY_STALE_MS = 15_000;
const SANDBOX_RECONCILE_MS = 5 * 60_000;
const BACKGROUND_CONCURRENCY = 2;

export interface WorkerJobPayload {
    projectPublicId: string;
    operationPublicId: string;
}

export interface WorkerRuntimeOptions {
    env: BackendEnv;
    db: AppDatabase;
    logger: Logger;
    onExecuteOperation: (payload: WorkerJobPayload) => Promise<void>;
    onExecuteRestore: (payload: WorkerJobPayload) => Promise<void>;
    onReconcileSandboxes?: () => Promise<void>;
    onUpdateConversationSummary?: (payload: ConversationSummaryJobPayload) => Promise<void>;
    onCaptureThumbnail?: (payload: ThumbnailCaptureJobPayload) => Promise<void>;
    onProcessVideoJob?: (payload: VideoJobPayload) => Promise<void>;
    onExtractMemory?: (payload: MemoryExtractionJobPayload) => Promise<void>;
}

export interface WorkerRuntimeHandle {
    close(): Promise<void>;
}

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

function createGuardedInterval(
    label: string,
    intervalMs: number,
    logger: Logger,
    task: () => Promise<void>,
): { timer: ReturnType<typeof setInterval>; runOnce: () => Promise<void> } {
    let running = false;
    const runOnce = async (): Promise<void> => {
        if (running) {
            return;
        }
        running = true;
        try {
            await task();
        } catch (err) {
            logger.error({ err, task: label }, "Worker periodic task failed");
        } finally {
            running = false;
        }
    };
    const timer = setInterval(() => {
        void runOnce();
    }, intervalMs);
    return { timer, runOnce };
}

function extractJobPayload(job: Job): WorkerJobPayload | null {
    const data = job.data as Partial<WorkerJobPayload> | undefined;
    if (typeof data?.projectPublicId !== "string" || typeof data?.operationPublicId !== "string") {
        return null;
    }
    return {
        projectPublicId: data.projectPublicId,
        operationPublicId: data.operationPublicId,
    };
}

function createBullConnection(redisUrl: string, logger: Logger): Redis {
    const conn = new Redis(redisUrl, { maxRetriesPerRequest: null });
    conn.on("error", (err) => {
        logger.error({ err }, "Worker Redis connection error");
    });
    return conn;
}

function createOperationWorker(
    queueName: string,
    concurrency: number,
    connection: Redis,
    logger: Logger,
    processor: (job: Job) => Promise<void>,
): Worker {
    const worker = new Worker(queueName, processor, { connection, concurrency });
    worker.on("failed", (job, err) => {
        const data = job?.data as Partial<WorkerJobPayload> | undefined;
        logger.error(
            {
                err,
                queue: queueName,
                job_id: job?.id,
                job_name: job?.name,
                attempts_made: job?.attemptsMade,
                project_id: data?.projectPublicId,
                operation_id: data?.operationPublicId,
            },
            "BullMQ job failed",
        );
    });
    worker.on("stalled", (jobId) => {
        logger.warn({ queue: queueName, job_id: jobId }, "BullMQ job stalled");
    });
    worker.on("error", (err) => {
        logger.error({ err, queue: queueName }, "BullMQ worker error");
    });
    return worker;
}

interface StaleOperationRow {
    id: bigint;
    publicId: string;
    kind: string;
    updatedAt: Date;
    projectPublicId: string;
}

async function recoverSingleOperation(
    db: AppDatabase,
    agentQueue: Queue,
    backgroundQueue: Queue,
    logger: Logger,
    op: StaleOperationRow,
): Promise<void> {
    const isRestore = op.kind === "restore";
    const topic = isRestore ? "queue:background" : "queue:agent-execution";
    const [pendingOutbox] = await db
        .select({ id: outboxEvents.id })
        .from(outboxEvents)
        .where(
            and(
                eq(outboxEvents.aggregateId, op.id),
                eq(outboxEvents.topic, topic),
                inArray(outboxEvents.status, ["pending", "publishing"]),
            ),
        )
        .limit(1);
    if (pendingOutbox) {
        return;
    }
    const dispatchAt = await db.transaction(async (tx) => {
        const [row] = await tx
            .select({
                status: projectOperations.status,
                updatedAt: projectOperations.updatedAt,
                workerLeaseExpiresAt: projectOperations.workerLeaseExpiresAt,
            })
            .from(projectOperations)
            .where(eq(projectOperations.id, op.id))
            .for("update");
        const cutoffMs = Date.now() - RECOVERY_STALE_MS;
        if (!row || (row.status !== "queued" && row.status !== "preparing")) return null;
        if (row.workerLeaseExpiresAt && row.workerLeaseExpiresAt.getTime() > Date.now()) {
            return null;
        }
        if (row.updatedAt.getTime() >= cutoffMs) return null;
        await tx
            .update(projectOperations)
            .set({ updatedAt: new Date() })
            .where(eq(projectOperations.id, op.id));
        return new Date();
    });
    if (!dispatchAt) return;
    const jobId = `recover-${op.publicId}-${dispatchAt.getTime()}`;
    const payload: WorkerJobPayload = {
        projectPublicId: op.projectPublicId,
        operationPublicId: op.publicId,
    };
    const queue = isRestore ? backgroundQueue : agentQueue;
    const jobName = isRestore ? "restore.queued" : "operation.recovered";
    await queue.add(jobName, payload, { jobId });
    logger.info({ operation_id: op.publicId, job_id: jobId }, "Re-enqueued stale operation");
}

async function scanAndRecoverOperations(
    db: AppDatabase,
    agentQueue: Queue,
    backgroundQueue: Queue,
    logger: Logger,
): Promise<void> {
    await recoverExpiredExecutions(db);
    await recoverOrphanedRunningOperations(db);
    await recoverDueVideoJobs(db, logger);
    const cutoff = new Date(Date.now() - RECOVERY_STALE_MS);
    const staleOps = await db
        .select({
            id: projectOperations.id,
            publicId: projectOperations.publicId,
            kind: projectOperations.kind,
            updatedAt: projectOperations.updatedAt,
            workerLeaseExpiresAt: projectOperations.workerLeaseExpiresAt,
            projectPublicId: projects.publicId,
        })
        .from(projectOperations)
        .innerJoin(projects, eq(projects.id, projectOperations.projectId))
        .where(
            and(
                inArray(projectOperations.status, ["queued", "preparing"]),
                isNull(projectOperations.finishedAt),
                lt(projectOperations.updatedAt, cutoff),
            ),
        )
        .limit(50);

    for (const op of staleOps) {
        if (op.workerLeaseExpiresAt && op.workerLeaseExpiresAt.getTime() > Date.now()) continue;
        await recoverSingleOperation(db, agentQueue, backgroundQueue, logger, op);
    }
}

function extractSummaryPayload(job: Job): ConversationSummaryJobPayload | null {
    const data = job.data as Partial<ConversationSummaryJobPayload> | undefined;
    if (
        typeof data?.projectPublicId !== "string" ||
        typeof data?.conversationPublicId !== "string"
    ) {
        return null;
    }
    return {
        projectPublicId: data.projectPublicId,
        conversationPublicId: data.conversationPublicId,
        versionId: typeof data.versionId === "string" ? data.versionId : undefined,
    };
}

function extractThumbnailPayload(job: Job): ThumbnailCaptureJobPayload | null {
    const data = job.data as Partial<ThumbnailCaptureJobPayload> | undefined;
    if (typeof data?.projectPublicId !== "string" || typeof data?.versionPublicId !== "string") {
        return null;
    }
    return {
        projectPublicId: data.projectPublicId,
        versionPublicId: data.versionPublicId,
    };
}

function extractVideoJobPayload(job: Job): VideoJobPayload | null {
    const data = job.data as Partial<VideoJobPayload> | undefined;
    if (typeof data?.projectPublicId !== "string" || typeof data?.jobPublicId !== "string") {
        return null;
    }
    return { projectPublicId: data.projectPublicId, jobPublicId: data.jobPublicId };
}

function extractMemoryJobPayload(job: Job): MemoryExtractionJobPayload | null {
    const data = job.data as Partial<MemoryExtractionJobPayload> | undefined;
    if (
        typeof data?.projectPublicId !== "string" ||
        typeof data?.operationPublicId !== "string" ||
        (data.triggerKind !== "plan_approval" && data.triggerKind !== "build_delivery")
    ) {
        return null;
    }
    return {
        projectPublicId: data.projectPublicId,
        operationPublicId: data.operationPublicId,
        triggerKind: data.triggerKind,
        versionPublicId:
            typeof data.versionPublicId === "string" ? data.versionPublicId : undefined,
        planArtifactPublicId:
            typeof data.planArtifactPublicId === "string" ? data.planArtifactPublicId : undefined,
    };
}

async function dispatchBackgroundJob(options: WorkerRuntimeOptions, job: Job): Promise<void> {
    if (job.name === MEMORY_EXTRACT_EVENT_TYPE && options.onExtractMemory) {
        const payload = extractMemoryJobPayload(job);
        if (!payload) {
            options.logger.warn({ jobId: job.id }, "Skipping malformed memory extraction job");
            return;
        }
        await options.onExtractMemory(payload);
        return;
    }
    if (job.name === VIDEO_JOB_EVENT_TYPE && options.onProcessVideoJob) {
        const payload = extractVideoJobPayload(job);
        if (!payload) {
            options.logger.warn({ jobId: job.id }, "Skipping malformed video job");
            return;
        }
        await options.onProcessVideoJob(payload);
        return;
    }
    if (job.name === "restore.queued") {
        const payload = extractJobPayload(job);
        if (!payload) {
            options.logger.warn({ jobId: job.id }, "Skipping malformed restore job");
            return;
        }
        await options.onExecuteRestore(payload);
        return;
    }
    if (job.name === "conversation.summarize" && options.onUpdateConversationSummary) {
        const payload = extractSummaryPayload(job);
        if (!payload) {
            options.logger.warn({ jobId: job.id }, "Skipping malformed conversation summary job");
            return;
        }
        await options.onUpdateConversationSummary(payload);
        return;
    }
    if (job.name === "version.thumbnail" && options.onCaptureThumbnail) {
        const payload = extractThumbnailPayload(job);
        if (!payload) {
            options.logger.warn({ jobId: job.id }, "Skipping malformed thumbnail capture job");
            return;
        }
        await options.onCaptureThumbnail(payload);
    }
}

function createRuntimeWorkers(options: WorkerRuntimeOptions) {
    const { env, logger } = options;
    const agentConn = createBullConnection(env.REDIS_URL, logger);
    const bgConn = createBullConnection(env.REDIS_URL, logger);

    const agentWorker = createOperationWorker(
        "agent-execution",
        env.AB_MAX_CONCURRENT_BUILDS,
        agentConn,
        logger,
        async (job) => {
            const payload = extractJobPayload(job);
            if (!payload) {
                logger.warn({ jobId: job.id }, "Skipping malformed agent-execution job");
                return;
            }
            await options.onExecuteOperation(payload);
        },
    );

    const bgWorker = createOperationWorker(
        "background",
        BACKGROUND_CONCURRENCY,
        bgConn,
        logger,
        async (job) => {
            await dispatchBackgroundJob(options, job);
        },
    );

    return { agentConn, bgConn, agentWorker, bgWorker };
}

export async function startWorkerRuntime(
    options: WorkerRuntimeOptions,
): Promise<WorkerRuntimeHandle> {
    const { env, db, logger } = options;
    const ownerId = `worker-${process.pid}-${nanoid(8)}`;
    const heartbeat = await startWorkerHeartbeat(env.REDIS_URL, ownerId);
    const dispatcher = createOutboxDispatcher(db, env.REDIS_URL, ownerId, logger);
    const stopControlListener = await startOperationControlListener(env.REDIS_URL, logger);
    const { agentConn, bgConn, agentWorker, bgWorker } = createRuntimeWorkers(options);

    const recoveryConn = createBullConnection(env.REDIS_URL, logger);
    const agentQueue = new Queue("agent-execution", { connection: recoveryConn });
    const backgroundQueue = new Queue("background", { connection: recoveryConn });

    const timers: Array<ReturnType<typeof setInterval>> = [];
    const outboxLoop = createGuardedInterval(
        "outbox-dispatch",
        OUTBOX_POLL_MS,
        logger,
        async () => {
            await dispatcher.dispatchBatch(OUTBOX_BATCH_SIZE);
        },
    );
    timers.push(outboxLoop.timer);

    const recoveryLoop = createGuardedInterval(
        "recovery-scan",
        RECOVERY_SCAN_MS,
        logger,
        async () => {
            await scanAndRecoverOperations(db, agentQueue, backgroundQueue, logger);
            await recoverExpiredBackgroundModelRequests(db);
        },
    );
    timers.push(recoveryLoop.timer);

    timers.push(
        createGuardedInterval(
            "execution-detail-retention",
            SANDBOX_RECONCILE_MS,
            logger,
            async () => {
                await purgeExpiredOperationDetails(
                    options.db,
                    new Date(),
                    options.env.AB_DATA_ROOT,
                );
            },
        ).timer,
    );

    if (options.onReconcileSandboxes) {
        const reconcile = options.onReconcileSandboxes;
        timers.push(
            createGuardedInterval("sandbox-reconcile", SANDBOX_RECONCILE_MS, logger, reconcile)
                .timer,
        );
    }

    await recoveryLoop.runOnce();

    return {
        async close(): Promise<void> {
            for (const timer of timers) {
                clearInterval(timer);
            }
            await Promise.all([agentWorker.close(), bgWorker.close()]);
            await Promise.all([agentQueue.close(), backgroundQueue.close()]);
            await stopControlListener();
            await dispatcher.close();
            await heartbeat.close();
            await Promise.all([agentConn.quit(), bgConn.quit(), recoveryConn.quit()]);
        },
    };
}
