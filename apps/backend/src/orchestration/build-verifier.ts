import path from "node:path";
import { isExcludedProjectPath } from "../infrastructure/git/bare-repo-manager.js";
import type {
    SandboxFileEntry,
    SandboxProvider,
} from "../infrastructure/sandbox/sandbox-provider.js";

export interface BuildVerifyResult {
    readonly ok: boolean;
    readonly buildLogs: string;
    readonly healthOk: boolean;
    readonly errorSummary?: string;
}

const DEFAULT_WORKSPACE_ROOT = "/workspace";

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
        const encoded = Buffer.from(entry.content, "utf8").toString("base64");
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
): Promise<void> {
    const root = normalizeRoot(workspaceRoot);
    const normalizedEntries: SandboxFileEntry[] = files.map((file) => ({
        path: toContainerPath(root, file.path),
        content: file.content,
    }));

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
        `if [ -d /opt/ab-template/node_modules ] && [ ! -e "${root}/node_modules" ]; then ln -s /opt/ab-template/node_modules "${root}/node_modules"; fi`,
    ];
    await provider.exec(sandboxId, linkCmd, { cwd: root, timeoutMs: 15_000 });
}

const HEALTH_VERIFY_SCRIPT = [
    "PORT=3000 HOST=127.0.0.1 APP_MODE=preview_owner node dist/server/runtime/server.js >/tmp/ab-verify-server.log 2>&1 &",
    "SERVER_PID=$!",
    "OK=0",
    "for i in 1 2 3 4 5 6 7 8 9 10; do",
    "    if curl -sf http://127.0.0.1:3000/__ab/health >/dev/null 2>&1; then",
    "        OK=1",
    "        break",
    "    fi",
    "    sleep 0.5",
    "done",
    "kill $SERVER_PID 2>/dev/null || true",
    "wait $SERVER_PID 2>/dev/null || true",
    'if [ "$OK" -ne 1 ]; then',
    "    cat /tmp/ab-verify-server.log 2>/dev/null || true",
    "    exit 1",
    "fi",
].join("\n");

export async function runBuildAndVerify(
    provider: SandboxProvider,
    sandboxId: string,
    workspaceRoot = DEFAULT_WORKSPACE_ROOT,
): Promise<BuildVerifyResult> {
    const root = normalizeRoot(workspaceRoot);
    const buildRes = await provider.exec(sandboxId, ["npm", "run", "build"], {
        cwd: root,
        env: { AB_PREVIEW_INSTRUMENT: "1" },
        timeoutMs: 120_000,
    });
    const buildLogs = [buildRes.stdout, buildRes.stderr].filter(Boolean).join("\n").trim();
    if (buildRes.exitCode !== 0) {
        return {
            ok: false,
            buildLogs,
            healthOk: false,
            errorSummary: buildLogs.slice(-2000) || `Build exited with code ${buildRes.exitCode}`,
        };
    }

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
            errorSummary:
                healthLogs.slice(-2000) || "Server failed to respond to /__ab/health on port 3000",
        };
    }

    return { ok: true, buildLogs: combinedLogs, healthOk: true };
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
): Promise<SandboxFileEntry[]> {
    const root = normalizeRoot(workspaceRoot);
    const rawPaths = await listAllPaths(provider, sandboxId, root);
    const collected: SandboxFileEntry[] = [];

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
