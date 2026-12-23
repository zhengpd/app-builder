import http from "node:http";
import type { AddressInfo } from "node:net";
import { Redis } from "ioredis";
import { desc, eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    post,
    registerU0aLifecycle,
    state,
} from "./u0a-infra-fixtures.js";
import { operationEvents, projectOperations } from "../infrastructure/db/schema/index.js";
import { getProjectEventsChannel } from "../infrastructure/queue/outbox-dispatcher.js";

registerU0aLifecycle();

async function waitFor(
    condition: () => boolean | Promise<boolean>,
    timeoutMs: number,
): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await condition()) return true;
        await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return false;
}

it("keeps SSE open after request stream completion, delivers pubsub wakeups, and cleans up on client close", async () => {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", {
        prompt: "SSE live stream test",
        mode: "plan",
    });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data;

    await fx.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (fx.app.server.address() as AddressInfo).port;
    const channel = getProjectEventsChannel(projectId);
    const redis = new Redis(fx.env.REDIS_URL, { maxRetriesPerRequest: null });
    const marker = `sse-marker-${Date.now()}`;

    let req: http.ClientRequest | null = null;
    let body = "";
    try {
        req = http.get({
            host: "127.0.0.1",
            port,
            path: `/api/v1/projects/${projectId}/events`,
            headers: { cookie: state.cookie, accept: "text/event-stream" },
        });
        req.on("response", (res) => res.on("data", (chunk: Buffer) => (body += chunk.toString())));

        expect(await waitFor(() => body.includes("event: stream.heartbeat"), 4_000)).toBe(true);
        expect(
            await waitFor(async () => {
                const res = await redis.pubsub("numsub", channel);
                return Number(res[1]) >= 1;
            }, 4_000),
        ).toBe(true);

        // Give request.raw IncomingMessage close (fires right after GET body read) a chance to misfire.
        await new Promise((resolve) => setTimeout(resolve, 700));
        expect(req.destroyed).toBe(false);

        const [op] = await fx.dbClient.db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.publicId, operationId));
        const [lastEvent] = await fx.dbClient.db
            .select({ sequence: operationEvents.sequence })
            .from(operationEvents)
            .where(eq(operationEvents.operationId, op!.id))
            .orderBy(desc(operationEvents.sequence))
            .limit(1);
        await fx.dbClient.db.insert(operationEvents).values({
            projectId: op!.projectId,
            operationId: op!.id,
            sequence: (lastEvent?.sequence ?? 0n) + 1n,
            eventType: "sse.live_probe",
            visibility: "user",
            payload: { marker },
        });
        await redis.publish(channel, JSON.stringify({ type: "sse.live_probe" }));

        expect(
            await waitFor(() => body.includes("sse.live_probe") && body.includes(marker), 4_000),
        ).toBe(true);

        req.destroy();
        req = null;
        expect(
            await waitFor(async () => {
                const res = await redis.pubsub("numsub", channel);
                return Number(res[1]) === 0;
            }, 4_000),
        ).toBe(true);
    } finally {
        req?.destroy();
        redis.disconnect();
    }
});
