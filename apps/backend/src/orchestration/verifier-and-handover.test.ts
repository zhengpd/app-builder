import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { loadBackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import { InMemorySandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { processConversationSummaryJob } from "./background-jobs.js";
import {
    checkSqlMigrationCompatibility,
    prepareSandboxWorkspace,
    runBuildAndVerify,
} from "./build-verifier.js";
import { runOwnerEnvSqliteHandover } from "./sqlite-handover-runner.js";

const silentLogger = pino({ level: "silent" });
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ab-stream-b-"));
    tempDirs.push(dir);
    return dir;
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) {
            await rm(dir, { recursive: true, force: true });
        }
    }
});

function createSelectChain(result: unknown[]) {
    const chain = Object.assign(Promise.resolve(result), {
        from: () => chain,
        leftJoin: () => chain,
        for: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: () => Promise.resolve(result),
    });
    return chain;
}

function createFakeDb(selectQueue: unknown[][]) {
    const inserts: Array<{ table: unknown; values: unknown }> = [];
    const updates: Array<{ table: unknown; values: unknown }> = [];
    let insertId = 200n;

    const db = {
        transaction: async (callback: (executor: AppDatabase) => Promise<unknown>) =>
            callback(db as unknown as AppDatabase),
        select: () => createSelectChain(selectQueue.shift() ?? []),
        insert: (table: unknown) => ({
            values: (values: unknown) => {
                inserts.push({ table, values });
                const id = insertId++;
                return Object.assign(Promise.resolve(), {
                    returning: () => Promise.resolve([{ id }]),
                });
            },
        }),
        update: (table: unknown) => ({
            set: (values: unknown) => ({
                where: () => {
                    updates.push({ table, values });
                    return Promise.resolve();
                },
            }),
        }),
    };

    return { db: db as unknown as AppDatabase, inserts, updates };
}

describe("checkSqlMigrationCompatibility", () => {
    it("flags destructive DROP TABLE, DROP COLUMN, and NOT NULL without DEFAULT", () => {
        const result = checkSqlMigrationCompatibility([
            {
                path: "src/database/migrations/0001_bad.sql",
                content: [
                    "DROP TABLE legacy_users;",
                    "ALTER TABLE tasks DROP COLUMN old_flag;",
                    "ALTER TABLE tasks ADD COLUMN required_code TEXT NOT NULL;",
                ].join("\n"),
            },
        ]);
        expect(result.compatible).toBe(false);
        expect(result.violations).toHaveLength(3);
        expect(result.violations[0]).toContain("DROP TABLE");
        expect(result.violations[1]).toContain("DROP COLUMN");
        expect(result.violations[2]).toContain("DEFAULT");
    });

    it("accepts additive migrations with DEFAULT and ignores comments or non-migration files", () => {
        const result = checkSqlMigrationCompatibility([
            {
                path: "src/database/migrations/0002_safe.sql",
                content: [
                    "-- DROP TABLE commented_out;",
                    "/* DROP COLUMN also_commented; */",
                    "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);",
                    "ALTER TABLE notes ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal';",
                ].join("\n"),
            },
            {
                path: "src/web/notes.sql",
                content: "DROP TABLE ignored_non_migration;",
            },
        ]);
        expect(result.compatible).toBe(true);
        expect(result.violations).toEqual([]);
    });
});

describe("runBuildAndVerify", () => {
    it("blocks build when destructive SQL migration is detected", async () => {
        const provider = new InMemorySandboxProvider();
        const sbx = await provider.provision({ name: "bv-dest", kind: "build", image: "node:22" });
        await prepareSandboxWorkspace(provider, sbx.id, [
            {
                path: "src/database/migrations/0001_drop.sql",
                content: "DROP TABLE items;",
            },
        ]);

        const result = await runBuildAndVerify(provider, sbx.id);
        expect(result.ok).toBe(false);
        expect(result.migrationChecked).toBe(true);
        expect(result.migrationCompatible).toBe(false);
        expect(result.errorSummary).toContain("DROP TABLE");
        expect(provider.execHistory.some((h) => h.command[0] === "npm")).toBe(false);
    });

    it("runs build, drizzle-kit migrate, and health/root verification for additive migrations", async () => {
        const provider = new InMemorySandboxProvider({
            execHandler: (_inst, cmd) => {
                if (cmd[0] === "npm" && cmd[2] === "build") {
                    return { exitCode: 0, stdout: "build ok", stderr: "", durationMs: 2 };
                }
                return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 1 };
            },
        });
        const sbx = await provider.provision({ name: "bv-add", kind: "build", image: "node:22" });
        await prepareSandboxWorkspace(provider, sbx.id, [
            {
                path: "src/database/migrations/0001_add.sql",
                content: "ALTER TABLE items ADD COLUMN tag TEXT NOT NULL DEFAULT '';",
            },
        ]);

        const result = await runBuildAndVerify(provider, sbx.id, "/workspace", {
            acceptanceChecks: ["renders home"],
        });
        expect(result.ok).toBe(true);
        expect(result.healthOk).toBe(true);
        expect(result.migrationChecked).toBe(true);
        expect(result.migrationCompatible).toBe(true);
        const commands = provider.execHistory.map((entry) => entry.command.join(" "));
        expect(commands.some((c) => c.includes("drizzle-kit migrate"))).toBe(true);
        expect(
            commands.some((c) => c.includes("/__ab/health") && c.includes('d.status==="ok"')),
        ).toBe(true);
        expect(commands.some((c) => c.includes("127.0.0.1:3000/") && c.includes("ROOT_OK=1"))).toBe(
            true,
        );
    });
});

describe("processConversationSummaryJob", () => {
    it("is a no-op when there are no new messages after coveredThroughMessageSeq", async () => {
        const { db, inserts } = createFakeDb([
            [{ id: 10n, versionId: null }],
            [{ id: 20n }],
            [{ sequence: 5n }],
            [],
        ]);

        await processConversationSummaryJob(
            { db, logger: silentLogger },
            { projectPublicId: "prj_1", conversationPublicId: "conv_1" },
        );
        expect(inserts).toHaveLength(0);
    });

    it("persists deterministic summary for new messages", async () => {
        const { db, inserts } = createFakeDb([
            [{ id: 10n, versionId: 99n }],
            [{ id: 20n }],
            [{ id: 99n }],
            [],
            [
                { sequence: 1n, role: "user", status: "completed", content: "Build a CRM" },
                {
                    sequence: 2n,
                    role: "assistant",
                    status: "completed",
                    content: "Created contacts table and dashboard",
                },
            ],
        ]);

        await processConversationSummaryJob(
            { db, logger: silentLogger },
            { projectPublicId: "prj_1", conversationPublicId: "conv_1", versionId: "ver_1" },
        );
        expect(inserts).toHaveLength(1);
        const row = inserts[0]!.values as {
            coveredThroughMessageSeq: bigint;
            boundVersionId: bigint | null;
            summaryText: string;
        };
        expect(row.coveredThroughMessageSeq).toBe(2n);
        expect(row.boundVersionId).toBe(99n);
        expect(row.summaryText).toContain("Build a CRM");
        expect(row.summaryText).toContain("Created contacts table and dashboard");
    });
});

describe("runOwnerEnvSqliteHandover", () => {
    it("commits without handover on V1 when no existing data generation exists", async () => {
        const dataRoot = await makeTempDir();
        const env = loadBackendEnv({ AB_DATA_ROOT: dataRoot });
        const { db } = createFakeDb([[], [{ subdomainLabel: "app-v1" }]]);
        const provider = new InMemorySandboxProvider();
        const publishInvalidation = vi.fn(async () => {});

        const result = await runOwnerEnvSqliteHandover(
            {
                env,
                db,
                sandboxProvider: provider,
                logger: silentLogger,
                publishPreviewInvalidation: publishInvalidation,
            },
            {
                projectId: 1n,
                projectPublicId: "prj_v1",
                operationId: 5n,
                commitVersion: async () => ({ versionId: "ver_1", versionNumber: 1 }),
            },
        );
        expect(result).toEqual({ versionId: "ver_1", versionNumber: 1, handedOver: false });
        expect(publishInvalidation).toHaveBeenCalledWith("prj_v1", ["app-v1"]);
    });

    it("executes 6-step SQLite handover on V2+ upgrade excluding uploads", async () => {
        const dataRoot = await makeTempDir();
        const env = loadBackendEnv({ AB_DATA_ROOT: dataRoot });
        const srcKey = "app-envs/env_1/gens/gen-1";
        const srcDir = path.join(dataRoot, srcKey);
        await mkdir(path.join(srcDir, "uploads"), { recursive: true });
        await writeFile(path.join(srcDir, "app.db"), "sqlite-bytes");
        await writeFile(path.join(srcDir, "uploads", "avatar.png"), "upload-bytes");

        const provider = new InMemorySandboxProvider();
        const oldSbx = await provider.provision({ name: "old", kind: "preview", image: "node:22" });
        const publishInvalidation = vi.fn(async () => {});
        const { db, inserts, updates } = createFakeDb([
            [
                {
                    id: 11n,
                    publicId: "env_1",
                    projectId: 1n,
                    kind: "owner_preview",
                    status: "ready",
                    activeDataGenerationId: 21n,
                    activeSandboxId: 31n,
                    runtimeGeneration: 1n,
                },
            ],
            [
                {
                    id: 21n,
                    environmentId: 11n,
                    generationNumber: 1n,
                    storageKey: srcKey,
                    schemaVersion: "v1",
                },
            ],
            [{ subdomainLabel: "app-v2" }],
            [{ id: 31n, externalInstanceId: oldSbx.id }],
            [{ subdomainLabel: "app-v2" }],
        ]);

        const result = await runOwnerEnvSqliteHandover(
            {
                env,
                db,
                sandboxProvider: provider,
                logger: silentLogger,
                publishPreviewInvalidation: publishInvalidation,
            },
            {
                projectId: 1n,
                projectPublicId: "prj_v2",
                operationId: 9n,
                commitVersion: async () => ({ versionId: "ver_2", versionNumber: 2 }),
            },
        );
        expect(result).toEqual({ versionId: "ver_2", versionNumber: 2, handedOver: true });
        expect(await provider.listLiveInstances()).toHaveLength(0);
        expect(inserts).toHaveLength(1);
        const insertedGen = inserts[0]!.values as { storageKey: string };
        const copiedFiles = await readdir(path.join(dataRoot, insertedGen.storageKey));
        expect(copiedFiles).toEqual(["app.db"]);
        expect(publishInvalidation).toHaveBeenCalledTimes(2);
        expect(updates.length).toBeGreaterThanOrEqual(5);
    });
});
