import { nanoid } from "nanoid";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { loadBackendEnv } from "../config/env.js";
import { createLogger } from "../infrastructure/logger.js";
import { createDatabaseClient, type DatabaseClient } from "../infrastructure/db/client.js";
import { createRedisRateLimiter, type RateLimiter } from "../infrastructure/rate-limiter.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";
import {
    createOutboxDispatcher,
    type OutboxDispatcher,
} from "../infrastructure/queue/outbox-dispatcher.js";
import {
    operationInteractions,
    outboxEvents,
    projectOperations,
    projects,
    sessions,
    users,
    workspaceMembers,
    workspaces,
} from "../infrastructure/db/schema/index.js";
import { createApiServer } from "./create-api-server.js";
import type { AppServer } from "./create-base-server.js";

let dbClient: DatabaseClient;
let rateLimiter: RateLimiter;
let dispatcher: OutboxDispatcher;
let app: AppServer;
const createdUserPublicIds: string[] = [];

function extractSessionCookie(setCookie: string | string[] | undefined): string {
    const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
    const match = list.find((v) => v.startsWith("ab_session="));
    if (!match) {
        throw new Error("Missing ab_session cookie");
    }
    return match.split(";")[0]!;
}

beforeAll(() => {
    const env = loadBackendEnv();
    dbClient = createDatabaseClient(env.DATABASE_URL, 4);
    rateLimiter = createRedisRateLimiter(env.REDIS_URL);
    dispatcher = createOutboxDispatcher(dbClient.db, env.REDIS_URL, "test-dispatcher");
    app = createApiServer({
        logger: createLogger("api", "silent"),
        probes: [],
        deps: {
            env,
            db: dbClient.db,
            rateLimiter,
            objectStore: createLocalObjectStore(env.AB_DATA_ROOT),
        },
    });
});

afterAll(async () => {
    await app.close();
    await dispatcher.close();
    await rateLimiter.close();
    for (const pubId of createdUserPublicIds) {
        const [u] = await dbClient.db
            .select()
            .from(users)
            .where(eq(users.publicId, pubId))
            .limit(1);
        if (!u) {
            continue;
        }
        const wsList = await dbClient.db
            .select()
            .from(workspaces)
            .where(eq(workspaces.ownerUserId, u.id));
        for (const ws of wsList) {
            await dbClient.db.delete(projects).where(eq(projects.workspaceId, ws.id));
            await dbClient.db
                .delete(workspaceMembers)
                .where(eq(workspaceMembers.workspaceId, ws.id));
            await dbClient.db.delete(workspaces).where(eq(workspaces.id, ws.id));
        }
        await dbClient.db.delete(sessions).where(eq(sessions.userId, u.id));
        await dbClient.db.delete(users).where(eq(users.id, u.id));
    }
    await dbClient.close();
});

describe("Phase 04: first submit, Outbox dispatch, Steer, concurrent HITL race, and SSE replay (infra)", () => {
    it("atomically submits project, dispatches outbox, handles steer/stop, concurrent HITL race, and SSE replay", async () => {
        const boot = await app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
        const cookie = extractSessionCookie(boot.headers["set-cookie"]);
        createdUserPublicIds.push(boot.json().data.user.id);

        const idemKey = `submit-${nanoid(8)}`;
        const submit1 = await app.inject({
            method: "POST",
            url: "/api/v1/projects/submit",
            headers: { cookie, "idempotency-key": idemKey },
            payload: { prompt: "Build a personal task manager", mode: "build" },
        });
        expect(submit1.statusCode).toBe(201);
        const { projectId, operationId } = submit1.json().data;

        // Idempotency replay returns identical response
        const submitReplay = await app.inject({
            method: "POST",
            url: "/api/v1/projects/submit",
            headers: { cookie, "idempotency-key": idemKey },
            payload: { prompt: "Build a personal task manager", mode: "build" },
        });
        expect(submitReplay.statusCode).toBe(201);
        expect(submitReplay.json().data.projectId).toBe(projectId);

        // Same Idempotency-Key with different payload returns 409 IDEMPOTENCY_CONFLICT
        const submitConflict = await app.inject({
            method: "POST",
            url: "/api/v1/projects/submit",
            headers: { cookie, "idempotency-key": idemKey },
            payload: { prompt: "Different app", mode: "build" },
        });
        expect(submitConflict.statusCode).toBe(409);
        expect(submitConflict.json().error.code).toBe("IDEMPOTENCY_CONFLICT");

        // Outbox dispatcher delivers queued BullMQ & Redis Pub/Sub events
        const [submittedOp] = await dbClient.db
            .select({ id: projectOperations.id, projectId: projectOperations.projectId })
            .from(projectOperations)
            .where(eq(projectOperations.publicId, operationId));
        const delivered = await dispatcher.dispatchBatch(1_000);
        expect(delivered).toBeGreaterThanOrEqual(2);
        const deadline = Date.now() + 5_000;
        let pendingOutbox: (typeof outboxEvents.$inferSelect)[] = [];
        do {
            pendingOutbox = await dbClient.db
                .select()
                .from(outboxEvents)
                .where(
                    and(
                        eq(outboxEvents.status, "pending"),
                        inArray(outboxEvents.aggregateId, [
                            submittedOp!.id,
                            submittedOp!.projectId,
                        ]),
                    ),
                );
            if (!pendingOutbox.length) break;
            await new Promise((resolve) => setTimeout(resolve, 100));
        } while (Date.now() < deadline);
        expect(pendingOutbox).toHaveLength(0);

        // Append Steer instruction
        const steer = await app.inject({
            method: "POST",
            url: `/api/v1/projects/${projectId}/operations/${operationId}/instructions`,
            headers: { cookie, "idempotency-key": `inst-${nanoid(8)}` },
            payload: {
                content: "Add due date filter",
                clientSubmitId: "cli-1",
                deliveryMode: "steer",
            },
        });
        expect(steer.statusCode).toBe(201);
        expect(steer.json().data.deliveryMode).toBe("steer");

        // Concurrent HITL race: create one pending interaction and race two responds
        const [opRow] = await dbClient.db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.publicId, operationId))
            .limit(1);
        await dbClient.db
            .update(projectOperations)
            .set({ status: "waiting_for_user" })
            .where(eq(projectOperations.id, opRow!.id));
        const [interaction] = await dbClient.db
            .insert(operationInteractions)
            .values({
                publicId: nanoid(21),
                projectId: opRow!.projectId,
                operationId: opRow!.id,
                kind: "plan_approval",
                blockingScope: "operation",
                promptPayload: { q: "Approve plan?" },
                bindingSnapshot: { rev: 1 },
            })
            .returning();

        const [r1, r2] = await Promise.all([
            app.inject({
                method: "POST",
                url: `/api/v1/projects/${projectId}/operations/${operationId}/interactions/${interaction!.publicId}/respond`,
                headers: { cookie, "idempotency-key": `resp-${nanoid(8)}` },
                payload: { decision: "approve", payload: {} },
            }),
            app.inject({
                method: "POST",
                url: `/api/v1/projects/${projectId}/operations/${operationId}/interactions/${interaction!.publicId}/respond`,
                headers: { cookie, "idempotency-key": `resp-${nanoid(8)}` },
                payload: { decision: "reject", payload: {} },
            }),
        ]);
        const codes = [r1.statusCode, r2.statusCode].sort();
        expect(codes).toEqual([200, 409]);

        // SSE endpoint replays user-visible events + heartbeat
        const sse = await app.inject({
            method: "GET",
            url: `/api/v1/projects/${projectId}/events`,
            headers: { cookie },
        });
        expect(sse.statusCode).toBe(200);
        expect(sse.body).toContain("event: operation.status_changed");
        expect(sse.body).toContain("event: instruction.appended");
        expect(sse.body).toContain("event: interaction.resolved");
        expect(sse.body).toContain("event: stream.heartbeat");
    });
});
