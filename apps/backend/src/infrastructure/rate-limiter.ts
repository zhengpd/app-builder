import { Redis } from "ioredis";

export interface RateLimitResult {
    allowed: boolean;
    limit: number;
    remaining: number;
    retryAfterMs: number;
}

export interface RateLimiter {
    consume(key: string, limit: number, windowMs: number): Promise<RateLimitResult>;
    close(): Promise<void>;
}

export function createRedisRateLimiter(redisUrl: string): RateLimiter {
    const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2 });
    redis.on("error", () => {});

    return {
        async consume(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
            const fullKey = `ab:rl:${key}`;
            const count = await redis.incr(fullKey);
            if (count === 1) {
                await redis.pexpire(fullKey, windowMs);
            }
            const ttl = await redis.pttl(fullKey);
            const retryAfterMs = ttl > 0 ? ttl : windowMs;
            const remaining = Math.max(0, limit - count);
            return {
                allowed: count <= limit,
                limit,
                remaining,
                retryAfterMs: count <= limit ? 0 : retryAfterMs,
            };
        },
        async close(): Promise<void> {
            await redis.quit();
        },
    };
}
