import { access, constants, mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { Redis } from "ioredis";
import type { DependencyCheckResult } from "../domains/health/evaluate-readiness.js";

export type ReadinessProbe = () => Promise<DependencyCheckResult>;

async function measureProbe(name: string, fn: () => Promise<void>): Promise<DependencyCheckResult> {
    const start = Date.now();
    try {
        await fn();
        return { name, ok: true, latencyMs: Date.now() - start };
    } catch {
        return { name, ok: false, latencyMs: Date.now() - start };
    }
}

export function createPostgresProbe(databaseUrl: string): ReadinessProbe {
    return () =>
        measureProbe("postgres", async () => {
            const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 2000 });
            try {
                await pool.query("SELECT 1");
            } finally {
                await pool.end();
            }
        });
}

export function createRedisProbe(redisUrl: string): ReadinessProbe {
    return () =>
        measureProbe("redis", async () => {
            const redis = new Redis(redisUrl, {
                connectTimeout: 2000,
                maxRetriesPerRequest: 1,
                lazyConnect: true,
            });
            redis.on("error", () => {});
            try {
                await redis.connect();
                await redis.ping();
            } finally {
                redis.disconnect();
            }
        });
}

export function createStorageProbe(dataRoot: string): ReadinessProbe {
    return () =>
        measureProbe("storage", async () => {
            await mkdir(dataRoot, { recursive: true });
            await access(dataRoot, constants.R_OK | constants.W_OK);
        });
}
