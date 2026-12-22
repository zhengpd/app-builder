import { nanoid } from "nanoid";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { loadBackendEnv } from "../../config/env.js";
import { createDatabaseClient, type DatabaseClient } from "./client.js";
import {
    EXPECTED_PHYSICAL_TABLES,
    applicationDataGenerations,
    applicationEnvironments,
    conversations,
    messages,
    operationInteractions,
    projectOperations,
    projectRepositories,
    projectShares,
    projectVersions,
    projects,
    sandboxes,
    users,
    workspaces,
} from "./schema/index.js";

let client: DatabaseClient;
const createdUserIds: bigint[] = [];

function getPgErrorCode(error: unknown): string | undefined {
    if (!error || typeof error !== "object") {
        return undefined;
    }
    const direct = (error as { code?: string }).code;
    if (direct) {
        return direct;
    }
    const cause = (error as { cause?: { code?: string } }).cause;
    return cause?.code;
}

async function seedProjectFixture() {
    const [user] = await client.db
        .insert(users)
        .values({ publicId: nanoid(21) })
        .returning();
    createdUserIds.push(user!.id);

    const [workspace] = await client.db
        .insert(workspaces)
        .values({ publicId: nanoid(21), ownerUserId: user!.id, name: "Test WS" })
        .returning();

    const [project] = await client.db
        .insert(projects)
        .values({
            publicId: nanoid(21),
            workspaceId: workspace!.id,
            createdByUserId: user!.id,
            name: "Test Project",
        })
        .returning();

    return { user: user!, workspace: workspace!, project: project! };
}

beforeAll(() => {
    const env = loadBackendEnv();
    client = createDatabaseClient(env.DATABASE_URL, 4);
});

afterAll(async () => {
    for (const userId of createdUserIds) {
        const wsRows = await client.db
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.ownerUserId, userId));
        for (const ws of wsRows) {
            await client.db.delete(projects).where(eq(projects.workspaceId, ws.id));
            await client.db.delete(workspaces).where(eq(workspaces.id, ws.id));
        }
        await client.db.delete(users).where(eq(users.id, userId));
    }
    await client.close();
});

describe("PostgreSQL 58-table schema invariants (infra)", () => {
    it("contains all 58 physical tables and zero PostgreSQL native enum types", async () => {
        const tablesResult = await client.pool.query<{ table_name: string }>(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
        );
        const actualTables = tablesResult.rows.map((r) => r.table_name).sort();
        expect(actualTables).toEqual([...EXPECTED_PHYSICAL_TABLES].sort());

        const enumsResult = await client.pool.query<{ typname: string }>(
            "SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype = 'e' AND n.nspname = 'public'",
        );
        expect(enumsResult.rows).toHaveLength(0);
    });

    it("enforces single personal workspace per user and single active writer per project", async () => {
        const { user, project } = await seedProjectFixture();

        let dupWsErr: unknown;
        try {
            await client.db.insert(workspaces).values({
                publicId: nanoid(21),
                ownerUserId: user.id,
                kind: "personal",
                name: "Second Personal WS",
            });
        } catch (err) {
            dupWsErr = err;
        }
        expect(getPgErrorCode(dupWsErr)).toBe("23505");

        const [buildOp] = await client.db
            .insert(projectOperations)
            .values({
                publicId: nanoid(21),
                projectId: project.id,
                initiatedByUserId: user.id,
                kind: "build",
                status: "running",
            })
            .returning();

        // Concurrent plan is allowed alongside active build
        await client.db.insert(projectOperations).values({
            publicId: nanoid(21),
            projectId: project.id,
            initiatedByUserId: user.id,
            kind: "plan",
            status: "running",
        });

        // Second concurrent restore/build must be rejected by uq_project_operations_active_writer
        let writerErr: unknown;
        try {
            await client.db.insert(projectOperations).values({
                publicId: nanoid(21),
                projectId: project.id,
                initiatedByUserId: user.id,
                kind: "restore",
                status: "queued",
            });
        } catch (err) {
            writerErr = err;
        }
        expect(getPgErrorCode(writerErr)).toBe("23505");

        // Terminal status without finished_at violates CHECK constraint
        let checkErr: unknown;
        try {
            await client.db
                .update(projectOperations)
                .set({ status: "succeeded" })
                .where(eq(projectOperations.id, buildOp!.id));
        } catch (err) {
            checkErr = err;
        }
        expect(getPgErrorCode(checkErr)).toBe("23514");
    });

    it("enforces exclusive read_write SQLite mount lock on sandboxes", async () => {
        const { project } = await seedProjectFixture();
        const [envRow] = await client.db
            .insert(applicationEnvironments)
            .values({
                publicId: nanoid(21),
                projectId: project.id,
                kind: "owner_preview",
                status: "ready",
            })
            .returning();

        const [genRow] = await client.db
            .insert(applicationDataGenerations)
            .values({
                environmentId: envRow!.id,
                generationNumber: 1n,
                storageKey: `gen-${nanoid(12)}`,
                schemaVersion: "v1",
                status: "ready",
            })
            .returning();

        const [sb1] = await client.db
            .insert(sandboxes)
            .values({
                publicId: nanoid(21),
                projectId: project.id,
                environmentId: envRow!.id,
                purpose: "preview_owner",
                provider: "local-docker",
                imageDigest: "sha256:test",
                resourceLimits: { cpu: 1 },
                status: "stopping",
                mountedDataGenerationId: genRow!.id,
                mountMode: "read_write",
            })
            .returning();

        // Second read_write sandbox blocked even while first is in stopping state
        let rwConflict: unknown;
        try {
            await client.db.insert(sandboxes).values({
                publicId: nanoid(21),
                projectId: project.id,
                environmentId: envRow!.id,
                purpose: "migration",
                provider: "local-docker",
                imageDigest: "sha256:test",
                resourceLimits: { cpu: 1 },
                status: "provisioning",
                mountedDataGenerationId: genRow!.id,
                mountMode: "read_write",
            });
        } catch (err) {
            rwConflict = err;
        }
        expect(getPgErrorCode(rwConflict)).toBe("23505");

        // Transition first sandbox to terminated releases the lock
        await client.db
            .update(sandboxes)
            .set({ status: "terminated", terminatedAt: new Date() })
            .where(eq(sandboxes.id, sb1!.id));

        const [sb2] = await client.db
            .insert(sandboxes)
            .values({
                publicId: nanoid(21),
                projectId: project.id,
                environmentId: envRow!.id,
                purpose: "migration",
                provider: "local-docker",
                imageDigest: "sha256:test",
                resourceLimits: { cpu: 1 },
                status: "running",
                mountedDataGenerationId: genRow!.id,
                mountMode: "read_write",
            })
            .returning();
        expect(sb2!.id).toBeGreaterThan(0n);

        // Clean up sandbox mount ref before cascade delete in afterAll
        await client.db
            .update(sandboxes)
            .set({ mountedDataGenerationId: null })
            .where(eq(sandboxes.projectId, project.id));
    });

    it("enforces single unrevoked share, single pending op interaction, cross-project FK, and deferred circular FK", async () => {
        const fixtureA = await seedProjectFixture();
        const fixtureB = await seedProjectFixture();

        await client.db.insert(projectShares).values({
            publicId: nanoid(21),
            projectId: fixtureA.project.id,
            createdByUserId: fixtureA.user.id,
            tokenHash: `hash-${nanoid(16)}`,
            encryptedToken: "enc-token-1",
            keyVersion: "v1",
        });

        let shareConflict: unknown;
        try {
            await client.db.insert(projectShares).values({
                publicId: nanoid(21),
                projectId: fixtureA.project.id,
                createdByUserId: fixtureA.user.id,
                tokenHash: `hash-${nanoid(16)}`,
                encryptedToken: "enc-token-2",
                keyVersion: "v1",
            });
        } catch (err) {
            shareConflict = err;
        }
        expect(getPgErrorCode(shareConflict)).toBe("23505");

        const [op] = await client.db
            .insert(projectOperations)
            .values({
                publicId: nanoid(21),
                projectId: fixtureA.project.id,
                initiatedByUserId: fixtureA.user.id,
                kind: "build",
                status: "waiting_for_user",
            })
            .returning();

        await client.db.insert(operationInteractions).values({
            publicId: nanoid(21),
            projectId: fixtureA.project.id,
            operationId: op!.id,
            kind: "plan_approval",
            blockingScope: "operation",
            promptPayload: { q: "approve?" },
            bindingSnapshot: { rev: 1 },
        });

        let interactionConflict: unknown;
        try {
            await client.db.insert(operationInteractions).values({
                publicId: nanoid(21),
                projectId: fixtureA.project.id,
                operationId: op!.id,
                kind: "delivery_confirmation",
                blockingScope: "operation",
                promptPayload: { q: "merge?" },
                bindingSnapshot: { rev: 1 },
            });
        } catch (err) {
            interactionConflict = err;
        }
        expect(getPgErrorCode(interactionConflict)).toBe("23505");

        // Cross-project composite FK rejection: Project A message pointing to Project B conversation
        const [convB] = await client.db
            .insert(conversations)
            .values({
                publicId: nanoid(21),
                projectId: fixtureB.project.id,
                createdByUserId: fixtureB.user.id,
                title: "B Conv",
            })
            .returning();

        let crossProjectErr: unknown;
        try {
            await client.db.insert(messages).values({
                publicId: nanoid(21),
                projectId: fixtureA.project.id,
                conversationId: convB!.id,
                sequence: 1n,
                role: "user",
                type: "chat",
                content: "cross-project attempt",
            });
        } catch (err) {
            crossProjectErr = err;
        }
        expect(getPgErrorCode(crossProjectErr)).toBe("23503");

        // Deferred circular FK: projects.current_version_id <-> project_versions in one transaction
        await client.db.transaction(async (tx) => {
            const [repo] = await tx
                .insert(projectRepositories)
                .values({
                    projectId: fixtureA.project.id,
                    repositoryKey: `repo-${nanoid(12)}`,
                })
                .returning();

            const [ver] = await tx
                .insert(projectVersions)
                .values({
                    publicId: nanoid(21),
                    projectId: fixtureA.project.id,
                    versionNumber: 1n,
                    repositoryId: repo!.id,
                    commitOid: "abc123",
                    gitRef: "refs/versions/v1",
                    runtimeManifest: { template: "fullstack-ts-v1" },
                    summary: "Initial V1",
                })
                .returning();

            await tx
                .update(projects)
                .set({ currentVersionId: ver!.id })
                .where(eq(projects.id, fixtureA.project.id));

            const [{ current }] = await tx
                .select({ current: projects.currentVersionId })
                .from(projects)
                .where(eq(projects.id, fixtureA.project.id));
            expect(current).toBe(ver!.id);

            // Clear circular pointer before afterAll cleanup
            await tx
                .update(projects)
                .set({ currentVersionId: sql`NULL` })
                .where(eq(projects.id, fixtureA.project.id));
        });
    });
});
