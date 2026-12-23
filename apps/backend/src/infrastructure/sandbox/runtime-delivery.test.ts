import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { AppError } from "../../domains/errors.js";
import {
    commitFilesToRef,
    exportCleanProject,
    initBareRepo,
    listTree,
    readFileContent,
} from "../git/bare-repo-manager.js";
import {
    buildDockerRunArgs,
    InMemorySandboxProvider,
    OpenSandboxProvider,
} from "./sandbox-provider.js";
import {
    assertGenerationRollbackAllowed,
    assertSufficientHandoverDiskSpace,
    copySqliteFilesExcludingUploads,
    executeSqliteHandover,
    type SqliteHandoverHooks,
} from "./sqlite-handover.js";
import {
    FULLSTACK_TEMPLATE_ID,
    generateFullstackTemplateFiles,
    UPLOAD_MAX_ENV_BYTES,
    UPLOAD_MAX_FILE_BYTES,
} from "./template-scaffold.js";
import {
    buildPreviewSecurityHeaders,
    validatePreviewGeneration,
    validateVisualEditMessage,
} from "../../preview-proxy/preview-guard.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
    const base = path.resolve(process.cwd(), "tmp");
    await mkdir(base, { recursive: true });
    const dir = await mkdtemp(path.join(base, prefix));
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

describe("SandboxProvider adapters", () => {
    it("builds isolated docker run args with --network none and capability drop", () => {
        const args = buildDockerRunArgs({
            name: "sbx-preview-1",
            kind: "preview",
            image: "app-builder/node-runtime:22",
            mounts: [{ hostPath: "/var/ab/data/gen-1", containerPath: "/data" }],
            env: { APP_MODE: "preview_owner" },
            command: ["node", "dist/server/runtime/server.js"],
        });

        expect(args).toContain("--network");
        expect(args[args.indexOf("--network") + 1]).toBe("none");
        expect(args).toContain("--cap-drop=ALL");
        expect(args).toContain("--security-opt=no-new-privileges:true");
        expect(args).toContain("-v");
        expect(args).toContain("/var/ab/data/gen-1:/data:rw");
        expect(args[args.indexOf("--memory") + 1]).toBe("1024m");
    });

    it("rejects forbidden docker socket mounts", () => {
        expect(() =>
            buildDockerRunArgs({
                name: "bad-sbx",
                kind: "build",
                image: "node:22",
                mounts: [
                    { hostPath: "/var/run/docker.sock", containerPath: "/var/run/docker.sock" },
                ],
            }),
        ).toThrow(/Forbidden sandbox mount path/);
    });

    it("supports full lifecycle in InMemorySandboxProvider and OpenSandboxProvider", async () => {
        const provider = new InMemorySandboxProvider({
            execHandler: (_inst, cmd) => ({
                exitCode: 0,
                stdout: `ran:${cmd.join(" ")}`,
                stderr: "",
                durationMs: 2,
            }),
        });
        const inst = await provider.provision({
            name: "unit-sbx",
            kind: "verification",
            image: "node:22",
        });
        expect(inst.networkMode).toBe("none");
        expect((await provider.healthCheck(inst.id)).ok).toBe(true);

        const execRes = await provider.exec(inst.id, ["pnpm", "test"]);
        expect(execRes.stdout).toBe("ran:pnpm test");

        await provider.stop(inst.id);
        expect((await provider.healthCheck(inst.id)).status).toBe("stopped");
        await provider.terminate(inst.id);
        expect(await provider.listLiveInstances()).toHaveLength(0);

        const httpCalls: string[] = [];
        const openProvider = new OpenSandboxProvider({
            baseUrl: "https://sandbox.internal",
            apiToken: "tok_test",
            fetchImpl: async (url, init) => {
                httpCalls.push(`${init?.method ?? "GET"} ${String(url)}`);
                return new Response(
                    JSON.stringify({
                        id: "osbx-1",
                        provider: "opensandbox",
                        name: "remote",
                        kind: "preview",
                        status: "running",
                        networkMode: "none",
                        mounts: [],
                        labels: {},
                        createdAt: new Date().toISOString(),
                    }),
                    { status: 200, headers: { "content-type": "application/json" } },
                );
            },
        });
        const remote = await openProvider.provision({
            name: "remote",
            kind: "preview",
            image: "node:22",
        });
        expect(remote.id).toBe("osbx-1");
        expect(httpCalls[0]).toBe("POST https://sandbox.internal/v1/sandboxes");
    });
});

describe("fullstack-ts-v1 template scaffold", () => {
    it("generates core files with WAL SQLite, controlled uploads, and conditional Visual Edit plugin", () => {
        expect(FULLSTACK_TEMPLATE_ID).toBe("fullstack-ts-v1");
        const files = generateFullstackTemplateFiles({
            projectName: "Invoice Tracker",
            authEnabled: false,
        });
        const byPath = new Map(files.map((f) => [f.path, f]));

        expect(byPath.get("src/database/client.ts")?.content).toContain("journal_mode = WAL");
        expect(byPath.get("src/database/client.ts")?.content).toContain("foreign_keys = ON");

        const uploadGuard = byPath.get("src/server/uploads/guard.ts")?.content ?? "";
        expect(uploadGuard).toContain(`MAX_FILE_BYTES = 10 * 1024 * 1024`);
        expect(uploadGuard).toContain(`MAX_ENV_UPLOAD_BYTES = 200 * 1024 * 1024`);
        expect(uploadGuard).toContain("X-Content-Type-Options");
        expect(uploadGuard).toContain("<svg");
        expect(UPLOAD_MAX_FILE_BYTES).toBe(10 * 1024 * 1024);
        expect(UPLOAD_MAX_ENV_BYTES).toBe(200 * 1024 * 1024);

        const viteConfig = byPath.get("vite.config.ts")?.content ?? "";
        expect(viteConfig).toContain('process.env.AB_PREVIEW_INSTRUMENT === "1"');
        expect(viteConfig).toContain("data-ab-source");

        expect(byPath.has("src/server/auth/core.ts")).toBe(false);
    });

    it("includes auth schema, bootstrap-admin, reset-admin, and /admin/users when authEnabled is true", () => {
        const files = generateFullstackTemplateFiles({
            projectName: "Team Portal",
            authEnabled: true,
        });
        const byPath = new Map(files.map((f) => [f.path, f]));

        expect(byPath.has("src/database/schema/_auth.ts")).toBe(true);
        expect(byPath.has("src/server/auth/core.ts")).toBe(true);
        expect(byPath.has("src/web/pages/_admin-users.tsx")).toBe(true);
        expect(byPath.has("scripts/init-admin.ts")).toBe(true);
        expect(byPath.has("scripts/reset-admin.ts")).toBe(true);
        expect(byPath.get("src/server/runtime/server.ts")?.content).toContain(
            "/__ab/internal/bootstrap-admin",
        );
    });
});

describe("Bare Git repo manager & clean export", () => {
    it("excludes SQLite DBs, /data/uploads, .env secrets and strips Visual Edit instrumentation", async () => {
        const repoDir = path.join(await makeTempDir("ab-bare-"), "project.git");
        const exportDir = await makeTempDir("ab-export-");
        await initBareRepo(repoDir);

        const commit = await commitFilesToRef({
            repoDir,
            message: "Initial version",
            files: [
                {
                    path: "src/web/App.tsx",
                    content:
                        'export function App() { return <main data-ab-source="src/web/App.tsx:1:32"><h1>Hi</h1></main>; }\n',
                },
                {
                    path: "index.html",
                    content:
                        '<body><div id="root"></div>\n<script src="/__ab/visual-edit-bridge.js" defer></script>\n</body>\n',
                },
                { path: ".env", content: "APP_SESSION_SECRET=supersecret\n" },
                { path: ".env.example", content: "APP_SESSION_SECRET=change-me\n" },
                { path: "data/app.db", content: "sqlite-binary" },
                { path: "data/uploads/avatar.png", content: "png-binary" },
            ],
        });

        expect(commit.commitSha).toMatch(/^[0-9a-f]{40}$/);
        expect(commit.excludedFiles).toEqual([".env", "data/app.db", "data/uploads/avatar.png"]);

        const tree = await listTree(repoDir);
        expect(tree).toEqual([".env.example", "index.html", "src/web/App.tsx"]);
        expect(await readFileContent(repoDir, "refs/heads/main", ".env.example")).toContain(
            "change-me",
        );

        const exported = await exportCleanProject({ repoDir, targetDir: exportDir });
        expect(exported.strippedPaths).toEqual(["index.html", "src/web/App.tsx"]);
        expect(exported.files["src/web/App.tsx"]).not.toContain("data-ab-source");
        expect(exported.files["index.html"]).not.toContain("visual-edit-bridge.js");
        expect(exported.files[".env"]).toBeUndefined();
        expect(exported.files["data/app.db"]).toBeUndefined();
        expect(exported.files["data/uploads/avatar.png"]).toBeUndefined();
    });
});

describe("6-step SQLite version handover", () => {
    it("executes all 6 steps in order, sets hasAcceptedWrites latch, and preserves /data/uploads without copying", async () => {
        const sourceDir = await makeTempDir("ab-sqlite-src-");
        const targetDir = await makeTempDir("ab-sqlite-dst-");
        await writeFile(path.join(sourceDir, "app.db"), "sqlite-v1");
        await writeFile(path.join(sourceDir, "app.db-wal"), "wal-v1");
        await mkdir(path.join(sourceDir, "uploads"), { recursive: true });
        await writeFile(path.join(sourceDir, "uploads", "doc.pdf"), "%PDF-1.7");

        const steps: string[] = [];
        const hooks: SqliteHandoverHooks = {
            getDiskSpace: async () => {
                steps.push("1:disk-check");
                return { availableBytes: 500 * 1024 * 1024, currentSqliteBytes: 20 * 1024 * 1024 };
            },
            enterSwitchingAndDrain: async () => {
                steps.push("2a:drain");
            },
            stopOldSandbox: async () => {
                steps.push("2b:stop-old");
            },
            copySqliteConsistently: async (src, dst) => {
                steps.push("3:copy-sqlite");
                await copySqliteFilesExcludingUploads(src, dst);
                return { integrityOk: true, foreignKeysOk: true };
            },
            runIsolatedMigration: async () => {
                steps.push("4:migrate");
            },
            commitAtomicPointer: async () => {
                steps.push("5:pg-commit");
                return { versionId: "ver-2", generationId: "gen-2", runtimeGeneration: 2 };
            },
            activateNewSandbox: async () => {
                steps.push("6a:activate");
            },
            markHasAcceptedWrites: async () => {
                steps.push("6b:latch");
            },
            rollbackBeforeCommit: async () => {
                steps.push("rollback");
            },
            discardCandidateCopy: async () => {
                steps.push("discard");
            },
            enterRecoveringState: async () => {
                steps.push("recovering");
            },
        };

        const result = await executeSqliteHandover({
            sourceDataDir: sourceDir,
            targetDataDir: targetDir,
            hooks,
        });

        expect(result).toEqual({
            versionId: "ver-2",
            generationId: "gen-2",
            runtimeGeneration: 2,
            hasAcceptedWrites: true,
            preservedUploadsInPlace: true,
        });
        expect(steps).toEqual([
            "1:disk-check",
            "2a:drain",
            "2b:stop-old",
            "3:copy-sqlite",
            "4:migrate",
            "5:pg-commit",
            "6a:activate",
            "6b:latch",
        ]);

        const copiedEntries = await readdir(targetDir);
        expect(copiedEntries.sort()).toEqual(["app.db", "app.db-wal"]);
        expect(copiedEntries).not.toContain("uploads");
    });

    it("throws 507 INSUFFICIENT_DISK_SPACE when host disk is below 2.5x + 100 MB", () => {
        try {
            assertSufficientHandoverDiskSpace(120 * 1024 * 1024, 20 * 1024 * 1024);
            expect.unreachable("Expected disk space guard to throw");
        } catch (error) {
            expect(error).toBeInstanceOf(AppError);
            const appErr = error as AppError;
            expect(appErr.statusCode).toBe(507);
            expect(appErr.code).toBe("INSUFFICIENT_DISK_SPACE");
        }
    });

    it("rolls back cleanly before Step 5 and enforces one-way hasAcceptedWrites latch", async () => {
        const events: string[] = [];
        const hooks: SqliteHandoverHooks = {
            getDiskSpace: async () => ({
                availableBytes: 500 * 1024 * 1024,
                currentSqliteBytes: 10 * 1024 * 1024,
            }),
            enterSwitchingAndDrain: async () => {
                events.push("drain");
            },
            stopOldSandbox: async () => {
                events.push("stop");
            },
            copySqliteConsistently: async () => ({ integrityOk: true, foreignKeysOk: true }),
            runIsolatedMigration: async () => {
                throw new Error("migration_failed");
            },
            commitAtomicPointer: async () => {
                events.push("commit");
                return { versionId: "v2", generationId: "g2", runtimeGeneration: 2 };
            },
            activateNewSandbox: async () => {},
            markHasAcceptedWrites: async () => {},
            rollbackBeforeCommit: async () => {
                events.push("rollback");
            },
            discardCandidateCopy: async () => {
                events.push("discard");
            },
            enterRecoveringState: async () => {
                events.push("recovering");
            },
        };

        await expect(
            executeSqliteHandover({
                sourceDataDir: "/tmp/src",
                targetDataDir: "/tmp/dst",
                hooks,
            }),
        ).rejects.toThrow("migration_failed");

        expect(events).toEqual(["drain", "stop", "discard", "rollback"]);

        expect(() =>
            assertGenerationRollbackAllowed(
                { generationId: "gen-2", hasAcceptedWrites: true },
                "gen-1",
            ),
        ).toThrow(/Cannot roll back to retired SQLite data generation/);

        expect(() =>
            assertGenerationRollbackAllowed(
                { generationId: "gen-2", hasAcceptedWrites: false },
                "gen-1",
            ),
        ).not.toThrow();
    });
});

describe("Preview Proxy generation, security headers, and Visual Edit guards", () => {
    it("returns 409 PREVIEW_VERSION_STALE on stale write requests", () => {
        const writeCheck = validatePreviewGeneration({
            method: "POST",
            previewRuntimeGeneration: 1,
            envRuntimeGeneration: 2,
            previewVersionId: "ver-1",
            envActiveVersionId: "ver-2",
        });
        expect(writeCheck.ok).toBe(false);
        if (!writeCheck.ok) {
            expect(writeCheck.statusCode).toBe(409);
            expect(writeCheck.code).toBe("PREVIEW_VERSION_STALE");
            expect(writeCheck.details.latestVersionId).toBe("ver-2");
        }

        const readCheck = validatePreviewGeneration({
            method: "GET",
            previewRuntimeGeneration: 1,
            envRuntimeGeneration: 2,
        });
        expect(readCheck).toEqual({ ok: true, stale: true });
    });

    it("builds strict CSP frame-ancestors and nosniff headers", () => {
        const headers = buildPreviewSecurityHeaders({
            appOrigin: "https://app.example.com",
            allowLocalhost: false,
        });
        expect(headers["Content-Security-Policy"]).toContain(
            "frame-ancestors https://app.example.com;",
        );
        expect(headers["X-Content-Type-Options"]).toBe("nosniff");
        expect(headers["Referrer-Policy"]).toBe("no-referrer");
    });

    it("validates Visual Edit postMessage origin, nonce, previewId, and payload schema", () => {
        const valid = validateVisualEditMessage({
            origin: "https://abc123.preview.example.com",
            expectedOrigin: "https://abc123.preview.example.com",
            expectedPreviewId: "prv-1",
            expectedNonce: "nonce-12345678",
            data: {
                channel: "ab.visual_edit.v1",
                previewId: "prv-1",
                nonce: "nonce-12345678",
                type: "ab:element_selected",
                payload: {
                    route: "/invoices",
                    versionId: "ver-2",
                    sourceFile: "src/web/App.tsx",
                    line: 12,
                    col: 5,
                    selector: "main > h1",
                    textPreview: "Invoices",
                    rect: { x: 10, y: 20, width: 200, height: 40 },
                },
            },
        });
        expect(valid.ok).toBe(true);

        const badOrigin = validateVisualEditMessage({
            origin: "https://evil.example.com",
            expectedOrigin: "https://abc123.preview.example.com",
            expectedPreviewId: "prv-1",
            expectedNonce: "nonce-12345678",
            data: {},
        });
        expect(badOrigin).toEqual({ ok: false, reason: "origin_mismatch" });

        const badPayload = validateVisualEditMessage({
            origin: "https://abc123.preview.example.com",
            expectedOrigin: "https://abc123.preview.example.com",
            expectedPreviewId: "prv-1",
            expectedNonce: "nonce-12345678",
            data: {
                channel: "ab.visual_edit.v1",
                previewId: "prv-1",
                nonce: "nonce-12345678",
                type: "ab:region_capture_result",
                payload: {
                    dataUrl: "https://evil.example.com/fake.png",
                    rect: { x: 0, y: 0, width: 10, height: 10 },
                },
            },
        });
        expect(badPayload).toEqual({ ok: false, reason: "invalid_payload_schema" });
    });
});
