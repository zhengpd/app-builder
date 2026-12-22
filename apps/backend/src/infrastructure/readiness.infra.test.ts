import { describe, expect, it } from "vite-plus/test";
import { loadBackendEnv } from "../config/env.js";
import { createPostgresProbe, createRedisProbe, createStorageProbe } from "./readiness.js";

describe("infrastructure readiness probes", () => {
    it("connects to local PostgreSQL, Redis, and writable storage root", async () => {
        const env = loadBackendEnv();
        const [pg, redis, storage] = await Promise.all([
            createPostgresProbe(env.DATABASE_URL)(),
            createRedisProbe(env.REDIS_URL)(),
            createStorageProbe(env.AB_DATA_ROOT)(),
        ]);

        expect(storage.ok).toBe(true);
        expect(pg.ok).toBe(true);
        expect(redis.ok).toBe(true);
    });
});
