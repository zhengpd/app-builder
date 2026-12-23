import { rm } from "node:fs/promises";
import { nanoid } from "nanoid";
import { eq, inArray, or } from "drizzle-orm";
import { afterAll, beforeAll } from "vite-plus/test";
import { loadBackendEnv, type BackendEnv } from "../config/env.js";
import { createLogger } from "../infrastructure/logger.js";
import { createDatabaseClient, type DatabaseClient } from "../infrastructure/db/client.js";
import { createRedisRateLimiter, type RateLimiter } from "../infrastructure/rate-limiter.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";
import {
    acceptanceCriteria,
    acceptanceSetItems,
    applicationEnvironments,
    applicationMigrations,
    acceptanceSets,
    deliveryCandidates,
    messageAssets,
    messages,
    operationUsageSummaries,
    projectBuilds,
    projectOperations,
    projectRepositories,
    projectVersions,
    projects,
    sandboxes,
    sessions,
    users,
    verificationResults,
    verificationRuns,
    workspaceMembers,
    workspaces,
} from "../infrastructure/db/schema/index.js";
import { commitFilesToRef, initBareRepo } from "../infrastructure/git/bare-repo-manager.js";
import { resolveRepoDir } from "../infrastructure/git/repo-paths.js";
import { createApiServer } from "./create-api-server.js";
import type { AppServer } from "./create-base-server.js";

export const fx = {
    env: null as unknown as BackendEnv,
    dbClient: null as unknown as DatabaseClient,
    app: null as unknown as AppServer,
};
let rateLimiter: RateLimiter;
export const createdUserPublicIds: string[] = [];
const createdRepoDirs: string[] = [];

export const state = {
    cookie: "",
    projectId: "",
    firstOperationId: "",
    conversationId: "",
    followUpOperationId: "",
    versionOneId: "",
    versionTwoId: "",
    shareToken: "",
};

export function extractCookie(setCookie: string | string[] | undefined, name: string): string {
    const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
    const match = list.find((v) => v.startsWith(`${name}=`));
    if (!match) {
        throw new Error(`Missing ${name} cookie`);
    }
    return match.split(";")[0]!;
}

export function post(url: string, payload: object, extraHeaders: Record<string, string> = {}) {
    return fx.app.inject({
        method: "POST",
        url,
        headers: {
            cookie: state.cookie,
            "idempotency-key": `idem-${nanoid(10)}`,
            ...extraHeaders,
        },
        payload,
    });
}

export function get(url: string) {
    return fx.app.inject({ method: "GET", url, headers: { cookie: state.cookie } });
}

export async function finishOperation(operationPublicId: string, status: "failed" | "succeeded") {
    await fx.dbClient.db
        .update(projectOperations)
        .set({ status, finishedAt: new Date() })
        .where(eq(projectOperations.publicId, operationPublicId));
}

export async function seedRepository(projectId: bigint) {
    const [existing] = await fx.dbClient.db
        .select()
        .from(projectRepositories)
        .where(eq(projectRepositories.projectId, projectId))
        .limit(1);
    const repo =
        existing ??
        (
            await fx.dbClient.db
                .insert(projectRepositories)
                .values({ projectId, repositoryKey: `repo-${nanoid(12)}` })
                .returning()
        )[0]!;
    const repoDir = resolveRepoDir(fx.env.AB_DATA_ROOT, repo.repositoryKey);
    await initBareRepo(repoDir);
    createdRepoDirs.push(repoDir);
    const v1 = await commitFilesToRef({
        repoDir,
        message: "V1",
        files: [
            { path: "src/app.ts", content: "export const version = 1;\n" },
            { path: "README.md", content: "# Demo\n" },
        ],
    });
    const v2 = await commitFilesToRef({
        repoDir,
        message: "V2",
        files: [
            { path: "src/app.ts", content: "export const version = 2;\n" },
            { path: "README.md", content: "# Demo\n" },
            { path: "src/extra.ts", content: "export const extra = true;\n" },
        ],
    });
    return { repo, v1Sha: v1.commitSha, v2Sha: v2.commitSha };
}

export async function seedBuildOperation(projectId: bigint, userId: bigint) {
    const [op] = await fx.dbClient.db
        .insert(projectOperations)
        .values({
            publicId: nanoid(21),
            projectId,
            initiatedByUserId: userId,
            kind: "build",
            status: "succeeded",
            finishedAt: new Date(),
        })
        .returning();
    return op!;
}

export async function insertVersionRow(input: {
    projectId: bigint;
    repositoryId: bigint;
    operationId: bigint;
    commitOid: string;
    versionNumber: bigint;
    summary: string;
    baseVersionId?: bigint;
}) {
    const [ver] = await fx.dbClient.db
        .insert(projectVersions)
        .values({
            publicId: nanoid(21),
            projectId: input.projectId,
            versionNumber: input.versionNumber,
            repositoryId: input.repositoryId,
            commitOid: input.commitOid,
            gitRef: "refs/heads/main",
            operationId: input.operationId,
            baseVersionId: input.baseVersionId ?? null,
            runtimeManifest: { template: "fullstack-ts-v1" },
            summary: input.summary,
        })
        .returning();
    return ver!;
}

export async function insertSucceededBuild(input: {
    projectId: bigint;
    operationId: bigint;
    repositoryId: bigint;
    commitOid: string;
}) {
    const [build] = await fx.dbClient.db
        .insert(projectBuilds)
        .values({
            publicId: nanoid(21),
            projectId: input.projectId,
            operationId: input.operationId,
            repositoryId: input.repositoryId,
            commitOid: input.commitOid,
            gitRef: "refs/heads/main",
            templateVersion: "fullstack-ts-v1",
            runtimeVersion: "v1",
            imageDigest: "sha256:test-image",
            lockfileDigest: "sha256:test-lock",
            buildConfigSnapshot: {},
            status: "succeeded",
            finishedAt: new Date(),
        })
        .returning();
    return build!;
}

async function seedAcceptanceSet(projectId: bigint) {
    const [criterion] = await fx.dbClient.db
        .insert(acceptanceCriteria)
        .values({
            publicId: nanoid(21),
            projectId,
            logicalKey: "loads",
            revision: 1,
            category: "functional",
            description: "App loads without errors",
            assertionSpec: { kind: "smoke" },
        })
        .returning();
    const [set] = await fx.dbClient.db
        .insert(acceptanceSets)
        .values({ projectId, digest: `digest-${nanoid(8)}` })
        .returning();
    await fx.dbClient.db
        .insert(acceptanceSetItems)
        .values({ acceptanceSetId: set!.id, criterionId: criterion!.id });
    return { criterion: criterion!, set: set! };
}

export async function seedQualityChain(
    projectId: bigint,
    buildOpId: bigint,
    buildId: bigint,
    repositoryId: bigint,
) {
    const [candidate] = await fx.dbClient.db
        .insert(deliveryCandidates)
        .values({
            publicId: nanoid(21),
            projectId,
            operationId: buildOpId,
            repositoryId,
            commitOid: "quality-commit",
            gitRef: "refs/candidates/quality",
            impactLevel: "low",
            status: "committed",
        })
        .returning();
    const { criterion, set } = await seedAcceptanceSet(projectId);
    const [run] = await fx.dbClient.db
        .insert(verificationRuns)
        .values({
            publicId: nanoid(21),
            projectId,
            operationId: buildOpId,
            candidateId: candidate!.id,
            buildId,
            acceptanceSetId: set.id,
            executionStatus: "completed",
            verdict: "passed",
        })
        .returning();
    await fx.dbClient.db.insert(verificationResults).values({
        verificationRunId: run!.id,
        criterionId: criterion.id,
        outcome: "passed",
        severity: "blocking",
        summary: "Smoke check passed",
    });
    return candidate!;
}

async function cleanupSandboxRecords(projectIds: bigint[]) {
    const envs = await fx.dbClient.db
        .select({ id: applicationEnvironments.id })
        .from(applicationEnvironments)
        .where(inArray(applicationEnvironments.projectId, projectIds));
    const envIds = envs.map((row) => row.id);
    await fx.dbClient.db
        .delete(applicationMigrations)
        .where(inArray(applicationMigrations.projectId, projectIds));
    const scope = envIds.length
        ? or(inArray(sandboxes.projectId, projectIds), inArray(sandboxes.environmentId, envIds))
        : inArray(sandboxes.projectId, projectIds);
    await fx.dbClient.db.delete(sandboxes).where(scope);
}

async function cleanupWorkspaceProjects(wsId: bigint) {
    const wsProjects = await fx.dbClient.db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.workspaceId, wsId));
    const projectIds = wsProjects.map((p) => p.id);
    if (projectIds.length > 0) {
        await cleanupSandboxRecords(projectIds);
        await fx.dbClient.db
            .update(projectVersions)
            .set({ acceptanceSetId: null })
            .where(inArray(projectVersions.projectId, projectIds));
        await fx.dbClient.db
            .update(deliveryCandidates)
            .set({ acceptanceSetId: null, latestVerificationRunId: null })
            .where(inArray(deliveryCandidates.projectId, projectIds));
        await fx.dbClient.db
            .delete(operationUsageSummaries)
            .where(inArray(operationUsageSummaries.projectId, projectIds));
        await fx.dbClient.db
            .delete(verificationResults)
            .where(
                inArray(
                    verificationResults.verificationRunId,
                    fx.dbClient.db
                        .select({ id: verificationRuns.id })
                        .from(verificationRuns)
                        .where(inArray(verificationRuns.projectId, projectIds)),
                ),
            );
        await fx.dbClient.db
            .delete(verificationRuns)
            .where(inArray(verificationRuns.projectId, projectIds));
        await fx.dbClient.db
            .delete(acceptanceSetItems)
            .where(
                inArray(
                    acceptanceSetItems.acceptanceSetId,
                    fx.dbClient.db
                        .select({ id: acceptanceSets.id })
                        .from(acceptanceSets)
                        .where(inArray(acceptanceSets.projectId, projectIds)),
                ),
            );
        await fx.dbClient.db
            .delete(messageAssets)
            .where(
                inArray(
                    messageAssets.messageId,
                    fx.dbClient.db
                        .select({ id: messages.id })
                        .from(messages)
                        .where(inArray(messages.projectId, projectIds)),
                ),
            );
    }
    await fx.dbClient.db.delete(projects).where(eq(projects.workspaceId, wsId));
    await fx.dbClient.db.delete(workspaceMembers).where(eq(workspaceMembers.workspaceId, wsId));
    await fx.dbClient.db.delete(workspaces).where(eq(workspaces.id, wsId));
}

async function cleanupU0aData() {
    await fx.app.close();
    await rateLimiter.close();
    for (const pubId of createdUserPublicIds) {
        const [u] = await fx.dbClient.db
            .select()
            .from(users)
            .where(eq(users.publicId, pubId))
            .limit(1);
        if (!u) {
            continue;
        }
        const wsList = await fx.dbClient.db
            .select()
            .from(workspaces)
            .where(eq(workspaces.ownerUserId, u.id));
        for (const ws of wsList) {
            await cleanupWorkspaceProjects(ws.id);
        }
        await fx.dbClient.db.delete(sessions).where(eq(sessions.userId, u.id));
        await fx.dbClient.db.delete(users).where(eq(users.id, u.id));
    }
    for (const dir of createdRepoDirs) {
        await rm(dir, { recursive: true, force: true });
    }
    await fx.dbClient.close();
}

export function registerU0aLifecycle(): void {
    beforeAll(() => {
        fx.env = loadBackendEnv();
        fx.dbClient = createDatabaseClient(fx.env.DATABASE_URL, 4);
        rateLimiter = createRedisRateLimiter(fx.env.REDIS_URL);
        fx.app = createApiServer({
            logger: createLogger("api", "silent"),
            probes: [],
            deps: {
                env: fx.env,
                db: fx.dbClient.db,
                rateLimiter,
                objectStore: createLocalObjectStore(fx.env.AB_DATA_ROOT),
            },
        });
    });
    afterAll(cleanupU0aData);
}
