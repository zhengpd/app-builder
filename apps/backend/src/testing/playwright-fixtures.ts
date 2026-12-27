import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { nanoid } from "nanoid";
import { createApiServer } from "../api/create-api-server.js";
import { appendOperationEvent } from "../domains/operations/operation-service.js";
import { requireSession } from "../api/http-helpers.js";
import { loadBackendEnv } from "../config/env.js";
import { runServer } from "../entrypoints/run-server.js";
import { createDatabaseClient } from "../infrastructure/db/client.js";
import {
    auditEvents,
    idempotencyKeys,
    operationInteractions,
    outboxEvents,
    projectOperations,
    projectRepositories,
    projectVersions,
    projects,
    sessions,
    users,
    workspaceMembers,
    workspaceRecoveryAttempts,
    workspaceRecoveryCodes,
    workspaces,
} from "../infrastructure/db/schema/index.js";
import { commitFilesToRef, initBareRepo } from "../infrastructure/git/bare-repo-manager.js";
import { resolveRepoDir } from "../infrastructure/git/repo-paths.js";
import { createLogger } from "../infrastructure/logger.js";
import { createRedisRateLimiter } from "../infrastructure/rate-limiter.js";
import { createPostgresProbe, createRedisProbe } from "../infrastructure/readiness.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";

import { runIntentFixture, seedIntentRequirement } from "./playwright-intent-fixtures.js";

if (process.env.NODE_ENV !== "test" || process.env.AB_E2E_FIXTURE_SERVER !== "1") {
    throw new Error("Playwright fixtures require the test runner");
}

const fixtureBase = path.resolve(import.meta.dirname, "../../../../tmp");
await mkdir(fixtureBase, { recursive: true });
const fixtureRoot = await mkdtemp(path.join(fixtureBase, "playwright-e2e-"));
const env = loadBackendEnv({ ...process.env, AB_DATA_ROOT: fixtureRoot });
const dbClient = createDatabaseClient(env.DATABASE_URL, 4);
const { db } = dbClient;
const rateLimiter = createRedisRateLimiter(env.REDIS_URL);
const objectStore = createLocalObjectStore(env.AB_DATA_ROOT);
const deps = { env, db, rateLimiter, objectStore };
const logger = createLogger("api", "warn");
const app = createApiServer({
    logger,
    probes: [createPostgresProbe(env.DATABASE_URL), createRedisProbe(env.REDIS_URL)],
    deps,
});
const fixtureUsers = new Map<string, string>();

async function getFixtureProject(request: FastifyRequest, publicId: string) {
    const context = await requireSession(request, deps);
    if (!fixtureUsers.has(context.userPublicId)) {
        return null;
    }
    const [project] = await db
        .select()
        .from(projects)
        .where(and(eq(projects.workspaceId, context.workspaceId), eq(projects.publicId, publicId)))
        .limit(1);
    return project ?? null;
}

app.post("/__e2e/session", async (_request, reply) => {
    const response = await app.inject({
        method: "POST",
        url: "/api/v1/session/bootstrap",
        headers: { origin: env.AB_APP_ORIGIN },
    });
    if (response.statusCode !== 201) {
        throw new Error("Unable to create fixture session");
    }
    const { data } = response.json() as {
        data: { user: { id: string }; workspace: { id: string } };
    };
    fixtureUsers.set(data.user.id, data.workspace.id);
    reply.header("set-cookie", response.headers["set-cookie"]);
    return reply.code(201).send({ data });
});

app.post<{ Params: { projectId: string; operationId: string } }>(
    "/__e2e/projects/:projectId/operations/:operationId/approval",
    async (request, reply) => {
        const project = await getFixtureProject(request, request.params.projectId);
        if (!project) return reply.code(404).send();
        const [operation] = await db
            .select()
            .from(projectOperations)
            .where(
                and(
                    eq(projectOperations.projectId, project.id),
                    eq(projectOperations.publicId, request.params.operationId),
                ),
            )
            .limit(1);
        if (!operation) return reply.code(404).send();
        await db.transaction(async (tx) => {
            await tx
                .update(projectOperations)
                .set({ status: "waiting_for_user", phase: "planning" })
                .where(eq(projectOperations.id, operation.id));
            const interactionId = nanoid(21);
            const promptPayload = { message: "Review the proposed inventory plan." };
            await tx.insert(operationInteractions).values({
                publicId: interactionId,
                projectId: project.id,
                operationId: operation.id,
                kind: "plan_approval",
                blockingScope: "operation",
                promptPayload,
                bindingSnapshot: {},
            });
            await appendOperationEvent(tx, {
                projectId: project.id,
                projectPublicId: project.publicId,
                operationId: operation.id,
                operationPublicId: operation.publicId,
                eventType: "interaction.requested",
                visibility: "user",
                payload: {
                    operationId: operation.publicId,
                    interactionId,
                    kind: "plan_approval",
                    blockingScope: "operation",
                    status: "pending",
                    promptPayload,
                },
            });
        });
        return reply.code(204).send();
    },
);

app.post<{ Params: { projectId: string } }>(
    "/__e2e/projects/:projectId/delivery",
    async (request, reply) => {
        const project = await getFixtureProject(request, request.params.projectId);
        if (!project) return reply.code(404).send();
        const [repository] = await db
            .select()
            .from(projectRepositories)
            .where(eq(projectRepositories.projectId, project.id))
            .limit(1);
        const context = await requireSession(request, deps);
        if (!repository) throw new Error("Fixture project has no repository");
        const repoDir = resolveRepoDir(env.AB_DATA_ROOT, repository.repositoryKey);
        await initBareRepo(repoDir);
        const { commitSha } = await commitFilesToRef({
            repoDir,
            message: "Playwright fixture V1",
            files: [{ path: "README.md", content: "# Inventory workspace fixture\n" }],
        });
        await db.transaction(async (tx) => {
            const [operation] = await tx
                .insert(projectOperations)
                .values({
                    publicId: nanoid(21),
                    projectId: project.id,
                    initiatedByUserId: context.userId,
                    kind: "build",
                    status: "succeeded",
                    finishedAt: new Date(),
                })
                .returning();
            const [version] = await tx
                .insert(projectVersions)
                .values({
                    publicId: nanoid(21),
                    projectId: project.id,
                    repositoryId: repository.id,
                    operationId: operation!.id,
                    versionNumber: 1n,
                    commitOid: commitSha,
                    gitRef: "refs/heads/main",
                    summary: "Inventory fixture V1",
                    runtimeManifest: {},
                })
                .returning();
            await tx
                .update(projects)
                .set({ currentVersionId: version!.id })
                .where(eq(projects.id, project.id));
        });
        return reply.code(204).send();
    },
);

app.post<{ Params: { projectId: string; operationId: string } }>(
    "/__e2e/projects/:projectId/operations/:operationId/execute-intent",
    async (request, reply) => {
        const project = await getFixtureProject(request, request.params.projectId);
        if (!project) return reply.code(404).send();
        const data = await runIntentFixture(deps, logger, project, request.params.operationId);
        if (!data) return reply.code(404).send();
        return { data };
    },
);

app.post<{ Params: { projectId: string } }>(
    "/__e2e/projects/:projectId/confirmed-access-requirement",
    async (request, reply) => {
        const project = await getFixtureProject(request, request.params.projectId);
        if (!project) return reply.code(404).send();
        await seedIntentRequirement(db, project.id);
        return reply.code(204).send();
    },
);

async function cleanupFixtureUser(publicUserId: string, publicWorkspaceId: string) {
    const [user] = await db.select().from(users).where(eq(users.publicId, publicUserId)).limit(1);
    const [workspace] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.publicId, publicWorkspaceId))
        .limit(1);
    if (!user || !workspace) return;
    await db.transaction(async (tx) => {
        await tx
            .delete(outboxEvents)
            .where(
                and(
                    eq(outboxEvents.aggregateType, "project_operation"),
                    inArray(
                        outboxEvents.aggregateId,
                        tx
                            .select({ id: projectOperations.id })
                            .from(projectOperations)
                            .innerJoin(projects, eq(projects.id, projectOperations.projectId))
                            .where(eq(projects.workspaceId, workspace.id)),
                    ),
                ),
            );
        await tx.delete(auditEvents).where(eq(auditEvents.workspaceId, workspace.id));
        await tx.delete(projects).where(eq(projects.workspaceId, workspace.id));
        await tx
            .delete(workspaceRecoveryAttempts)
            .where(eq(workspaceRecoveryAttempts.workspaceId, workspace.id));
        await tx
            .delete(workspaceRecoveryCodes)
            .where(eq(workspaceRecoveryCodes.workspaceId, workspace.id));
        await tx.delete(workspaceMembers).where(eq(workspaceMembers.workspaceId, workspace.id));
        await tx
            .delete(idempotencyKeys)
            .where(eq(idempotencyKeys.actorScope, `ws:${publicWorkspaceId}`));
        await tx.delete(workspaces).where(eq(workspaces.id, workspace.id));
        await tx.delete(sessions).where(eq(sessions.userId, user.id));
        await tx.delete(users).where(eq(users.id, user.id));
    });
}

app.addHook("onClose", async () => {
    try {
        for (const [userId, workspaceId] of fixtureUsers) {
            try {
                await cleanupFixtureUser(userId, workspaceId);
            } catch (error) {
                logger.error({ err: error, userId, workspaceId }, "e2e_fixture_cleanup_failed");
            }
        }
    } finally {
        await rateLimiter.close();
        await dbClient.close();
        await rm(fixtureRoot, { recursive: true, force: true });
    }
});

runServer(logger, app, env.AB_API_PORT, "127.0.0.1");
