import { eq, inArray, sql } from "drizzle-orm";
import { Redis } from "ioredis";
import type { AppDatabase } from "./db/client.js";
import { outboxEvents, projectOperations } from "./db/schema/index.js";

export const WORKER_HEARTBEAT_PREFIX = "ab:worker:heartbeat:";
const HEARTBEAT_TTL_SEC = 15;
const HEARTBEAT_INTERVAL_MS = 5_000;

export interface WorkerHeartbeatHandle {
    close(): Promise<void>;
}

export interface SystemDiagnostics {
    readonly activeWorkers: number;
    readonly pendingOutboxCount: number;
    readonly oldestPendingOutboxAgeSec: number | null;
    readonly queuedOperationCount: number;
    readonly healthy: boolean;
}

export async function startWorkerHeartbeat(
    redisUrl: string,
    workerId: string,
): Promise<WorkerHeartbeatHandle> {
    const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
    redis.on("error", () => {});
    const key = `${WORKER_HEARTBEAT_PREFIX}${workerId}`;

    const beat = async () => {
        try {
            await redis.set(key, new Date().toISOString(), "EX", HEARTBEAT_TTL_SEC);
        } catch {
            // transient redis error; next interval will retry
        }
    };

    await beat();
    const timer = setInterval(() => {
        void beat();
    }, HEARTBEAT_INTERVAL_MS);

    return {
        async close(): Promise<void> {
            clearInterval(timer);
            await redis.del(key).catch(() => {});
            await redis.quit().catch(() => {});
        },
    };
}

export async function inspectSystemDiagnostics(
    db: AppDatabase,
    redisUrl: string,
): Promise<SystemDiagnostics> {
    const redis = new Redis(redisUrl, {
        connectTimeout: 2000,
        maxRetriesPerRequest: 1,
        lazyConnect: true,
    });
    redis.on("error", () => {});

    let activeWorkers = 0;
    try {
        await redis.connect();
        const keys = await redis.keys(`${WORKER_HEARTBEAT_PREFIX}*`);
        activeWorkers = keys.length;
    } catch {
        activeWorkers = 0;
    } finally {
        redis.disconnect();
    }

    const [outboxStats] = await db
        .select({
            count: sql<number>`count(*)::int`,
            oldestAt: sql<Date | null>`min(${outboxEvents.createdAt})`,
        })
        .from(outboxEvents)
        .where(eq(outboxEvents.status, "pending"));

    const [queuedStats] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(projectOperations)
        .where(inArray(projectOperations.status, ["queued", "preparing"]));

    const pendingOutboxCount = Number(outboxStats?.count ?? 0);
    const queuedOperationCount = Number(queuedStats?.count ?? 0);
    const oldestAt = outboxStats?.oldestAt ? new Date(outboxStats.oldestAt) : null;
    const oldestPendingOutboxAgeSec = oldestAt
        ? Math.max(0, Math.floor((Date.now() - oldestAt.getTime()) / 1000))
        : null;
    const healthy =
        activeWorkers > 0 && (oldestPendingOutboxAgeSec === null || oldestPendingOutboxAgeSec < 30);

    return {
        activeWorkers,
        pendingOutboxCount,
        oldestPendingOutboxAgeSec,
        queuedOperationCount,
        healthy,
    };
}
