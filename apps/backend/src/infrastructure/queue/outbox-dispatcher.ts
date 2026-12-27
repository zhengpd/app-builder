import { and, asc, eq, gt, isNotNull, lt, lte, ne, notExists, or } from "drizzle-orm";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import type { Logger } from "pino";
import type { AppDatabase } from "../db/client.js";
import { outboxEvents, projectOperations } from "../db/schema/index.js";
import {
    OPERATION_CONTROL_CHANNEL,
    OPERATION_CONTROL_TOPIC,
} from "../../orchestration/operation-control-channel.js";

export interface OutboxDispatcher {
    dispatchBatch(limit?: number): Promise<number>;
    close(): Promise<void>;
}

const LEASE_MS = 30_000;

export function getProjectEventsChannel(projectPublicId: string): string {
    return `ab:project:${projectPublicId}:events`;
}

async function claimOutboxBatch(db: AppDatabase, ownerId: string, limit: number) {
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + LEASE_MS);
    return db.transaction(async (tx) => {
        const priorWorker = tx
            .select({ id: projectOperations.id })
            .from(projectOperations)
            .where(
                and(
                    eq(projectOperations.id, outboxEvents.aggregateId),
                    isNotNull(projectOperations.workerId),
                    gt(projectOperations.workerLeaseExpiresAt, now),
                ),
            );
        const candidates = await tx
            .select()
            .from(outboxEvents)
            .where(
                and(
                    or(
                        and(
                            eq(outboxEvents.status, "pending"),
                            lte(outboxEvents.nextAttemptAt, now),
                        ),
                        and(
                            eq(outboxEvents.status, "publishing"),
                            lt(outboxEvents.leaseExpiresAt, now),
                        ),
                    ),
                    or(ne(outboxEvents.eventType, "operation.resumed"), notExists(priorWorker)),
                ),
            )
            .orderBy(asc(outboxEvents.nextAttemptAt), asc(outboxEvents.id))
            .limit(limit)
            .for("update", { skipLocked: true });

        for (const row of candidates) {
            await tx
                .update(outboxEvents)
                .set({ status: "publishing", leaseOwner: ownerId, leaseExpiresAt: leaseUntil })
                .where(eq(outboxEvents.id, row.id));
        }
        return candidates;
    });
}

async function recordOutboxFailure(
    db: AppDatabase,
    row: typeof outboxEvents.$inferSelect,
    err: unknown,
): Promise<void> {
    const nextAttempts = row.attemptCount + 1;
    const failed = nextAttempts >= row.maxAttempts;
    const backoffMs = Math.min(60_000, 1000 * 2 ** Math.min(nextAttempts, 6));
    await db
        .update(outboxEvents)
        .set({
            status: failed ? "failed" : "pending",
            attemptCount: nextAttempts,
            nextAttemptAt: new Date(Date.now() + backoffMs),
            lastError: err instanceof Error ? err.message : "Unknown dispatch error",
            leaseOwner: null,
            leaseExpiresAt: null,
        })
        .where(eq(outboxEvents.id, row.id));
}

async function publishOutboxRow(
    db: AppDatabase,
    publisher: Redis,
    getQueue: (topic: string) => Queue,
    row: typeof outboxEvents.$inferSelect,
): Promise<void> {
    const payload = row.payload as Record<string, unknown>;
    if (row.topic === "pubsub:operation-events") {
        const channel = getProjectEventsChannel(String(payload.projectPublicId ?? ""));
        await publisher.publish(channel, JSON.stringify(payload));
    } else if (row.topic === OPERATION_CONTROL_TOPIC) {
        await publisher.publish(OPERATION_CONTROL_CHANNEL, JSON.stringify(payload));
    } else if (row.topic.startsWith("queue:")) {
        await getQueue(row.topic).add(row.eventType, payload, { jobId: row.eventId });
    }
    await db
        .update(outboxEvents)
        .set({
            status: "published",
            publishedAt: new Date(),
            leaseOwner: null,
            leaseExpiresAt: null,
        })
        .where(eq(outboxEvents.id, row.id));
}

function logOutboxFailure(
    logger: Logger | undefined,
    row: typeof outboxEvents.$inferSelect,
    err: unknown,
): void {
    if (!logger) return;
    const nextAttempt = row.attemptCount + 1;
    const fields = {
        err,
        outbox_id: row.id.toString(),
        topic: row.topic,
        attempt: nextAttempt,
    };
    if (nextAttempt >= row.maxAttempts) {
        logger.error(fields, "outbox_dispatch_exhausted");
    } else {
        logger.warn(fields, "outbox_dispatch_failed");
    }
}

export function createOutboxDispatcher(
    db: AppDatabase,
    redisUrl: string,
    ownerId: string,
    logger?: Logger,
): OutboxDispatcher {
    const publisher = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
    publisher.on("error", (err) => {
        logger?.warn({ err, component: "publisher" }, "outbox_redis_error");
    });
    const queueConnection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    queueConnection.on("error", (err) => {
        logger?.warn({ err, component: "queue" }, "outbox_redis_error");
    });
    const queues = new Map<string, Queue>();

    const getQueue = (topic: string): Queue => {
        const name = topic.replace(/^queue:/, "");
        let q = queues.get(name);
        if (!q) {
            q = new Queue(name, { connection: queueConnection });
            queues.set(name, q);
        }
        return q;
    };

    return {
        async dispatchBatch(limit = 20): Promise<number> {
            const claimed = await claimOutboxBatch(db, ownerId, limit);
            let delivered = 0;
            for (const row of claimed) {
                try {
                    await publishOutboxRow(db, publisher, getQueue, row);
                    delivered += 1;
                } catch (err) {
                    logOutboxFailure(logger, row, err);
                    await recordOutboxFailure(db, row, err);
                }
            }
            return delivered;
        },
        async close(): Promise<void> {
            await Promise.all([...queues.values()].map((q) => q.close()));
            await publisher.quit();
            await queueConnection.quit();
        },
    };
}
