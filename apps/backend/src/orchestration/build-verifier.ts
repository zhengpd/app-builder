import path from "node:path";
import { isExcludedProjectPath } from "../infrastructure/git/bare-repo-manager.js";
import { resolvePreviewTemplateConfig } from "../infrastructure/sandbox/preview-template.js";
import type {
    SandboxFileEntry,
    SandboxProvider,
} from "../infrastructure/sandbox/sandbox-provider.js";
import { summarizeModelErrorLogs } from "./failure-log-summary.js";

export type BuildVerifyFailureStage = "migration" | "build" | "health";

export interface BuildVerifyResult {
    readonly ok: boolean;
    readonly buildLogs: string;
    readonly healthOk: boolean;
    readonly errorSummary?: string;
    readonly failedStage?: BuildVerifyFailureStage;
    readonly platformFailure?: "preview_instrumentation";
    readonly controlBuild?: { exitCode: number; durationMs: number; summary: string };
    readonly migrationChecked?: boolean;
    readonly migrationCompatible?: boolean;
}

export interface MigrationCompatibilityResult {
    readonly compatible: boolean;
    readonly violations: string[];
}

export interface BuildVerifyOptions {
    readonly acceptanceChecks?: readonly string[];
}

const DEFAULT_WORKSPACE_ROOT = "/workspace";
const MIGRATION_FILE_PATTERN = /(?:^|\/)src\/database\/migrations\/[^/]+\.sql$/i;

function normalizeRoot(workspaceRoot: string): string {
    return path.posix.normalize(workspaceRoot).replace(/\/+$/, "") || DEFAULT_WORKSPACE_ROOT;
}

function toContainerPath(root: string, filePath: string): string {
    const cleaned = filePath.replaceAll("\\", "/").replace(/^\/+/, "");
    if (filePath.startsWith(`${root}/`)) {
        return filePath;
    }
    return path.posix.join(root, cleaned);
}

function toRelativePath(root: string, containerPath: string): string {
    const prefix = `${root}/`;
    if (containerPath.startsWith(prefix)) {
        return containerPath.slice(prefix.length);
    }
    return containerPath.replace(/^\/+/, "");
}

function isSkippedForCollection(relPath: string): boolean {
    if (!relPath || relPath === ".") return true;
    if (
        relPath === "dist" ||
        relPath.startsWith("dist/") ||
        relPath === "node_modules" ||
        relPath.startsWith("node_modules/")
    ) {
        return true;
    }
    return isExcludedProjectPath(relPath);
}

async function writeFilesFallback(
    provider: SandboxProvider,
    sandboxId: string,
    entries: readonly SandboxFileEntry[],
): Promise<void> {
    for (const entry of entries) {
        const dir = path.posix.dirname(entry.path);
        const encoded = Buffer.isBuffer(entry.content)
            ? entry.content.toString("base64")
            : Buffer.from(entry.content, "utf8").toString("base64");
        const res = await provider.exec(sandboxId, [
            "sh",
            "-c",
            `mkdir -p "$1" && printf '%s' "$2" | base64 -d > "$3"`,
            "--",
            dir,
            encoded,
            entry.path,
        ]);
        if (res.exitCode !== 0) {
            throw new Error(`Failed to write ${entry.path}: ${res.stderr}`);
        }
    }
}

export async function prepareSandboxWorkspace(
    provider: SandboxProvider,
    sandboxId: string,
    files: readonly SandboxFileEntry[],
    workspaceRoot = DEFAULT_WORKSPACE_ROOT,
): Promise<readonly string[]> {
    const root = normalizeRoot(workspaceRoot);
    const unrecognized: string[] = [];
    const normalizedEntries: SandboxFileEntry[] = files.map((file) => {
        if (Buffer.isBuffer(file.content)) {
            return { path: toContainerPath(root, file.path), content: file.content };
        }
        const resolved = resolvePreviewTemplateConfig(file.path, file.content);
        if (resolved.status === "unrecognized_legacy") unrecognized.push(file.path);
        return { path: toContainerPath(root, file.path), content: resolved.content };
    });

    if (normalizedEntries.length > 0) {
        if (provider.writeFiles) {
            await provider.writeFiles(sandboxId, normalizedEntries);
        } else {
            await writeFilesFallback(provider, sandboxId, normalizedEntries);
        }
    }

    const linkCmd = [
        "sh",
        "-c",
        `if [ -d /opt/ab-template/node_modules ]; then if [ ! -e "${root}/node_modules" ]; then ln -s /opt/ab-template/node_modules "${root}/node_modules"; fi; else echo "MISSING_TEMPLATE_NODE_MODULES" >&2; exit 2; fi`,
    ];
    const linkRes = await provider.exec(sandboxId, linkCmd, { cwd: root, timeoutMs: 15_000 });
    if (linkRes.exitCode !== 0) {
        throw new Error(
            linkRes.stderr.includes("MISSING_TEMPLATE_NODE_MODULES")
                ? "Sandbox image is missing /opt/ab-template/node_modules. Build app-builder/sandbox-base:v1 from infra/Dockerfile.sandbox-base and set AB_SANDBOX_IMAGE=app-builder/sandbox-base:v1."
                : `Failed to link template node_modules: ${linkRes.stderr || linkRes.stdout}`,
        );
    }
    return unrecognized;
}

function stripSqlComments(sqlText: string): string {
    return sqlText.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function inspectMigrationStatement(filePath: string, statement: string): string[] {
    const violations: string[] = [];
    if (/\bDROP\s+TABLE\b/i.test(statement)) {
        violations.push(`${filePath}: Destructive DROP TABLE is not allowed`);
    }
    if (/\bDROP\s+COLUMN\b/i.test(statement)) {
        violations.push(`${filePath}: Destructive DROP COLUMN is not allowed`);
    }
    const isAddNotNull =
        /\bALTER\s+TABLE\b[\s\S]*?\bADD\s+(?:COLUMN\s+)?[\s\S]*?\bNOT\s+NULL\b/i.test(statement);
    if (isAddNotNull && !/\bDEFAULT\b/i.test(statement)) {
        violations.push(
            `${filePath}: ALTER TABLE ADD COLUMN NOT NULL requires an explicit DEFAULT`,
        );
    }
    return violations;
}

export function checkSqlMigrationCompatibility(
    files: readonly SandboxFileEntry[],
): MigrationCompatibilityResult {
    const violations: string[] = [];
    for (const file of files) {
        if (typeof file.content !== "string") continue;
        const normalized = file.path.replaceAll("\\", "/");
        if (!MIGRATION_FILE_PATTERN.test(normalized)) {
            continue;
        }
        const statements = stripSqlComments(file.content)
            .split(";")
            .map((part) => part.trim())
            .filter(Boolean);
        for (const stmt of statements) {
            violations.push(...inspectMigrationStatement(file.path, stmt));
        }
    }
    return { compatible: violations.length === 0, violations };
}

const MIGRATION_VERIFY_SCRIPT = [
    "rm -rf /tmp/verify-data && mkdir -p /tmp/verify-data",
    "APP_DATA_DIR=/tmp/verify-data DATABASE_URL=file:/tmp/verify-data/app.db npx --no-install drizzle-kit migrate",
].join(" && ");

const HEALTH_VERIFY_SCRIPT = [
    "mkdir -p /tmp/verify-data",
    "PORT=3000 HOST=127.0.0.1 APP_MODE=preview_owner APP_DATA_DIR=/tmp/verify-data DATABASE_URL=file:/tmp/verify-data/app.db node dist/server/runtime/server.js >/tmp/ab-verify-server.log 2>&1 &",
    "SERVER_PID=$!",
    "trap 'kill $SERVER_PID 2>/dev/null || true; wait $SERVER_PID 2>/dev/null || true' EXIT",
    "HEALTH_OK=0",
    "for i in 1 2 3 4 5 6 7 8 9 10; do",
    `    if node -e 'fetch("http://127.0.0.1:3000/__ab/health").then(r=>r.ok?r.json():null).then(d=>process.exit(d&&d.status==="ok"?0:1)).catch(()=>process.exit(1))' 2>/dev/null; then`,
    "        HEALTH_OK=1",
    "        break",
    "    fi",
    "    sleep 0.5",
    "done",
    "ROOT_OK=0",
    'if [ "$HEALTH_OK" -eq 1 ]; then',
    `    if node -e 'fetch("http://127.0.0.1:3000/").then(async r=>process.exit(r.status===200&&/<!doctype|<html/i.test(await r.text())?0:1)).catch(()=>process.exit(1))' 2>/dev/null; then`,
    "        ROOT_OK=1",
    "    fi",
    "fi",
    "kill $SERVER_PID 2>/dev/null || true",
    "wait $SERVER_PID 2>/dev/null || true",
    'if [ "$HEALTH_OK" -ne 1 ] || [ "$ROOT_OK" -ne 1 ]; then',
    "    cat /tmp/ab-verify-server.log 2>/dev/null || true",
    "    exit 1",
    "fi",
].join("\n");

async function collectMigrationSqlFiles(
    provider: SandboxProvider,
    sandboxId: string,
    root: string,
): Promise<SandboxFileEntry[]> {
    const rawPaths = await listAllPaths(provider, sandboxId, root);
    const entries: SandboxFileEntry[] = [];
    for (const rawPath of rawPaths) {
        const relPath = toRelativePath(root, rawPath);
        if (!MIGRATION_FILE_PATTERN.test(relPath)) {
            continue;
        }
        const content = await readSingleFile(provider, sandboxId, toContainerPath(root, relPath));
        entries.push({ path: relPath, content });
    }
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return entries;
}

async function verifyMigrationsInSandbox(
    provider: SandboxProvider,
    sandboxId: string,
    root: string,
    buildLogs: string,
): Promise<BuildVerifyResult | null> {
    const res = await provider.exec(sandboxId, ["sh", "-c", MIGRATION_VERIFY_SCRIPT], {
        cwd: root,
        timeoutMs: 60_000,
    });
    const migLogs = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    const logs = [buildLogs, migLogs].filter(Boolean).join("\n").trim();
    if (res.exitCode !== 0) {
        return {
            ok: false,
            buildLogs: logs,
            healthOk: false,
            migrationChecked: true,
            migrationCompatible: false,
            failedStage: "migration",
            errorSummary: summarizeModelErrorLogs(
                migLogs,
                `Migration failed with exit code ${res.exitCode}`,
            ),
        };
    }
    return null;
}

async function verifyServerHealthAndRoot(
    provider: SandboxProvider,
    sandboxId: string,
    root: string,
    buildLogs: string,
    hasMigrations: boolean,
): Promise<BuildVerifyResult> {
    const healthRes = await provider.exec(sandboxId, ["sh", "-c", HEALTH_VERIFY_SCRIPT], {
        cwd: root,
        timeoutMs: 20_000,
    });
    const healthLogs = [healthRes.stdout, healthRes.stderr].filter(Boolean).join("\n").trim();
    const combinedLogs = [buildLogs, healthLogs].filter(Boolean).join("\n").trim();
    if (healthRes.exitCode !== 0) {
        return {
            ok: false,
            buildLogs: combinedLogs,
            healthOk: false,
            migrationChecked: hasMigrations,
            migrationCompatible: hasMigrations ? true : undefined,
            failedStage: "health",
            errorSummary: summarizeModelErrorLogs(
                healthLogs,
                "Server failed /__ab/health JSON status=ok or GET / 200 HTML verification",
            ),
        };
    }
    return {
        ok: true,
        buildLogs: combinedLogs,
        healthOk: true,
        migrationChecked: hasMigrations,
        migrationCompatible: hasMigrations ? true : undefined,
    };
}

async function confirmPreviewInstrumentationFailure(
    provider: SandboxProvider,
    sandboxId: string,
    root: string,
    buildLogs: string,
): Promise<{ exitCode: number; durationMs: number; summary: string } | null> {
    if (!/data-ab-source|app-builder-visual-edit-instrument/.test(buildLogs)) return null;

    // Vite clears dist/web for each build. An unsuccessful instrumented build
    // remains a failure even when the control build produces usable artifacts.
    const control = await provider.exec(sandboxId, ["npm", "run", "build"], {
        cwd: root,
        env: { AB_PREVIEW_INSTRUMENT: "0" },
        timeoutMs: 120_000,
    });
    const controlLogs = [control.stdout, control.stderr].filter(Boolean).join("\n").trim();
    return {
        exitCode: control.exitCode,
        durationMs: control.durationMs,
        summary: summarizeModelErrorLogs(
            controlLogs,
            "Control build completed without error output.",
        ).slice(0, 800),
    };
}

export async function runBuildAndVerify(
    provider: SandboxProvider,
    sandboxId: string,
    workspaceRoot = DEFAULT_WORKSPACE_ROOT,
    options?: BuildVerifyOptions,
): Promise<BuildVerifyResult> {
    void options?.acceptanceChecks;
    const root = normalizeRoot(workspaceRoot);
    const migrationFiles = await collectMigrationSqlFiles(provider, sandboxId, root);
    const hasMigrations = migrationFiles.length > 0;
    if (hasMigrations) {
        const compat = checkSqlMigrationCompatibility(migrationFiles);
        if (!compat.compatible) {
            return {
                ok: false,
                buildLogs: "",
                healthOk: false,
                migrationChecked: true,
                migrationCompatible: false,
                failedStage: "migration",
                errorSummary: `Incompatible SQL migration detected: ${compat.violations.join("; ")}`,
            };
        }
    }

    const buildRes = await provider.exec(sandboxId, ["npm", "run", "build"], {
        cwd: root,
        env: { AB_PREVIEW_INSTRUMENT: "1" },
        timeoutMs: 120_000,
    });
    const buildLogs = [buildRes.stdout, buildRes.stderr].filter(Boolean).join("\n").trim();
    if (buildRes.exitCode !== 0) {
        const controlBuild = await confirmPreviewInstrumentationFailure(
            provider,
            sandboxId,
            root,
            buildLogs,
        );
        const instrumentationFailure = controlBuild?.exitCode === 0;
        const baseSummary = summarizeModelErrorLogs(
            buildLogs,
            `Build failed (${buildRes.exitCode})`,
        );
        const errorSummary = controlBuild
            ? `${instrumentationFailure ? "Preview instrumentation failed. The control build passed with instrumentation disabled." : "Control build also failed; treating as application source failure."} Control exitCode=${controlBuild.exitCode} durationMs=${controlBuild.durationMs}. ${baseSummary}`
            : baseSummary;
        return {
            ok: false,
            buildLogs,
            healthOk: false,
            migrationChecked: hasMigrations,
            migrationCompatible: hasMigrations ? true : undefined,
            failedStage: "build",
            ...(instrumentationFailure ? { platformFailure: "preview_instrumentation" } : {}),
            ...(controlBuild ? { controlBuild } : {}),
            errorSummary,
        };
    }

    if (hasMigrations) {
        const migrationFail = await verifyMigrationsInSandbox(provider, sandboxId, root, buildLogs);
        if (migrationFail) {
            return migrationFail;
        }
    }

    return verifyServerHealthAndRoot(provider, sandboxId, root, buildLogs, hasMigrations);
}

async function listAllPaths(
    provider: SandboxProvider,
    sandboxId: string,
    root: string,
): Promise<readonly string[]> {
    if (provider.listFiles) {
        return provider.listFiles(sandboxId, root);
    }
    const res = await provider.exec(
        sandboxId,
        [
            "find",
            root,
            "-type",
            "f",
            "-not",
            "-path",
            `${root}/node_modules/*`,
            "-not",
            "-path",
            `${root}/dist/*`,
            "-not",
            "-path",
            `${root}/.git/*`,
        ],
        { cwd: root, timeoutMs: 30_000 },
    );
    return res.stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
}

async function readSingleFile(
    provider: SandboxProvider,
    sandboxId: string,
    absPath: string,
): Promise<string> {
    if (provider.readFile) {
        return provider.readFile(sandboxId, absPath);
    }
    const res = await provider.exec(sandboxId, ["cat", absPath]);
    if (res.exitCode !== 0) {
        throw new Error(`Failed to read ${absPath}: ${res.stderr}`);
    }
    return res.stdout;
}

export async function collectSandboxFiles(
    provider: SandboxProvider,
    sandboxId: string,
    workspaceRoot = DEFAULT_WORKSPACE_ROOT,
): Promise<Array<{ path: string; content: string }>> {
    const root = normalizeRoot(workspaceRoot);
    const rawPaths = await listAllPaths(provider, sandboxId, root);
    const collected: Array<{ path: string; content: string }> = [];

    for (const rawPath of rawPaths) {
        const relPath = toRelativePath(root, rawPath);
        if (isSkippedForCollection(relPath)) {
            continue;
        }
        const absPath = toContainerPath(root, relPath);
        const content = await readSingleFile(provider, sandboxId, absPath);
        collected.push({ path: relPath, content });
    }

    collected.sort((a, b) => a.path.localeCompare(b.path));
    return collected;
}
