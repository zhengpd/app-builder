import { createHash } from "node:crypto";
import path from "node:path";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { AgentRole, SubmitMode } from "@app-builder/contracts";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    artifacts,
    operationInteractions,
    projectOperations,
} from "../infrastructure/db/schema/index.js";
import type { SandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";

export { buildToolSchemas } from "./tool-schemas.js";

export const DEFAULT_LOCKED_PATHS: ReadonlySet<string> = new Set([
    "tsconfig.json",
    "vite.config.ts",
    "drizzle.config.ts",
    "src/database/client.ts",
    "src/server/runtime/server.ts",
    "src/server/uploads/guard.ts",
    "src/server/auth/core.ts",
    "src/database/schema/_auth.ts",
]);

export interface ToolExecutionContext {
    readonly sandboxProvider: SandboxProvider;
    readonly sandboxId: string;
    readonly workspaceRoot: string;
    readonly lockedPaths: ReadonlySet<string>;
    readonly mode: SubmitMode;
    readonly role: AgentRole;
    readonly db?: AppDatabase;
    readonly projectId?: bigint;
    readonly operationId?: bigint;
    readonly runId?: bigint;
}

export interface ToolCallRequest {
    readonly id?: string;
    readonly name: string;
    readonly parsedArguments?: Record<string, unknown>;
    readonly arguments?: Record<string, unknown>;
}

export interface ToolFinishedSignal {
    readonly kind: "plan" | "build";
    readonly summary: string;
    readonly acceptanceCriteria?: readonly string[];
    readonly planArtifactId?: string;
    readonly interactionId?: string;
}

export interface ToolExecutionResult {
    readonly ok: boolean;
    readonly output: string;
    readonly finished?: ToolFinishedSignal;
}

const SHELL_METACHAR_RE = /[;&|`$<>()\n\r]/;
const ALLOWED_EXEC_PREFIXES = [
    ["pnpm", "build"],
    ["pnpm", "typecheck"],
    ["npm", "run", "build"],
    ["npm", "run", "typecheck"],
    ["npx", "tsc", "--noEmit"],
    ["npx", "vite", "build"],
    ["ls"],
    ["cat"],
    ["node"],
] as const;

export function resolveSafeWorkspacePath(
    workspaceRoot: string,
    rawPath: string,
): { relPath: string; absPath: string } | { error: string } {
    if (!rawPath || rawPath.includes("\0")) {
        return { error: "Invalid file path." };
    }
    const root = path.posix.normalize(workspaceRoot).replace(/\/+$/, "") || "/workspace";
    const cleaned = rawPath.replaceAll("\\", "/");
    if (path.posix.isAbsolute(cleaned) || cleaned.startsWith("/")) {
        return { error: `Absolute paths are not allowed: ${rawPath}` };
    }
    const normalized = path.posix.normalize(cleaned);
    if (
        normalized === "." ||
        normalized === ".." ||
        normalized.startsWith("../") ||
        normalized.includes("/../")
    ) {
        return { error: `Path traversal is not allowed: ${rawPath}` };
    }
    const absPath = path.posix.join(root, normalized);
    if (absPath !== root && !absPath.startsWith(`${root}/`)) {
        return { error: `Path escapes workspace root: ${rawPath}` };
    }
    return { relPath: normalized, absPath };
}

function isLockedPath(relPath: string, lockedPaths: ReadonlySet<string>): boolean {
    return lockedPaths.has(relPath) || DEFAULT_LOCKED_PATHS.has(relPath);
}

function parseWhitelistedCommand(rawCommand: string): string[] | null {
    const trimmed = rawCommand.trim();
    if (!trimmed || SHELL_METACHAR_RE.test(trimmed)) {
        return null;
    }
    const tokens = trimmed.split(/\s+/);
    const matched = ALLOWED_EXEC_PREFIXES.some(
        (prefix) =>
            tokens.length >= prefix.length && prefix.every((part, idx) => tokens[idx] === part),
    );
    return matched ? tokens : null;
}

async function readWorkspaceFile(ctx: ToolExecutionContext, absPath: string): Promise<string> {
    if (ctx.sandboxProvider.readFile) {
        return ctx.sandboxProvider.readFile(ctx.sandboxId, absPath);
    }
    const res = await ctx.sandboxProvider.exec(ctx.sandboxId, ["cat", absPath], {
        cwd: ctx.workspaceRoot,
    });
    if (res.exitCode !== 0) {
        throw new Error(res.stderr || `Failed to read ${absPath}`);
    }
    return res.stdout;
}

async function writeWorkspaceFile(
    ctx: ToolExecutionContext,
    absPath: string,
    content: string,
): Promise<void> {
    if (ctx.sandboxProvider.writeFiles) {
        await ctx.sandboxProvider.writeFiles(ctx.sandboxId, [{ path: absPath, content }]);
        return;
    }
    const dir = path.posix.dirname(absPath);
    const encoded = Buffer.from(content, "utf8").toString("base64");
    const res = await ctx.sandboxProvider.exec(
        ctx.sandboxId,
        [
            "sh",
            "-c",
            `mkdir -p "$1" && printf '%s' "$2" | base64 -d > "$3"`,
            "--",
            dir,
            encoded,
            absPath,
        ],
        { cwd: ctx.workspaceRoot },
    );
    if (res.exitCode !== 0) {
        throw new Error(res.stderr || `Failed to write ${absPath}`);
    }
}

async function listWorkspaceFiles(ctx: ToolExecutionContext, targetDir: string): Promise<string[]> {
    const root = ctx.workspaceRoot.replace(/\/+$/, "");
    let rawPaths: readonly string[];
    if (ctx.sandboxProvider.listFiles) {
        rawPaths = await ctx.sandboxProvider.listFiles(ctx.sandboxId, targetDir);
    } else {
        const res = await ctx.sandboxProvider.exec(
            ctx.sandboxId,
            [
                "find",
                targetDir,
                "-maxdepth",
                "6",
                "-type",
                "f",
                "-not",
                "-path",
                "*/node_modules/*",
            ],
            { cwd: ctx.workspaceRoot },
        );
        rawPaths = res.stdout
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean);
    }
    return rawPaths
        .map((p) => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p))
        .filter(
            (p) =>
                !p.startsWith("node_modules/") && !p.startsWith("dist/") && !p.startsWith(".git/"),
        )
        .sort();
}

async function handleRepoReadFile(
    ctx: ToolExecutionContext,
    args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
    const resolved = resolveSafeWorkspacePath(ctx.workspaceRoot, String(args.path ?? ""));
    if ("error" in resolved) return { ok: false, output: resolved.error };
    try {
        const content = await readWorkspaceFile(ctx, resolved.absPath);
        const startLine =
            typeof args.startLine === "number" ? Math.max(1, args.startLine) : undefined;
        const endLine = typeof args.endLine === "number" ? Math.max(1, args.endLine) : undefined;
        if (startLine || endLine) {
            const lines = content.split("\n");
            const slice = lines.slice((startLine ?? 1) - 1, endLine ?? lines.length);
            return { ok: true, output: slice.join("\n") };
        }
        return { ok: true, output: content };
    } catch (error) {
        return { ok: false, output: error instanceof Error ? error.message : String(error) };
    }
}

async function handleRepoSearch(
    ctx: ToolExecutionContext,
    args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
    const query = String(args.query ?? "");
    if (!query) return { ok: false, output: "Search query is required." };
    const files = await listWorkspaceFiles(ctx, ctx.workspaceRoot);
    const root = ctx.workspaceRoot.replace(/\/+$/, "");
    const matches: string[] = [];
    for (const rel of files) {
        if (matches.length >= 50) break;
        try {
            const content = await readWorkspaceFile(ctx, `${root}/${rel}`);
            const lines = content.split("\n");
            for (let i = 0; i < lines.length && matches.length < 50; i += 1) {
                if (lines[i]!.includes(query)) {
                    matches.push(`${rel}:${i + 1}: ${lines[i]!.trim().slice(0, 160)}`);
                }
            }
        } catch {
            continue;
        }
    }
    return { ok: true, output: matches.length > 0 ? matches.join("\n") : "No matches found." };
}

async function handleFsWriteFile(
    ctx: ToolExecutionContext,
    args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
    const resolved = resolveSafeWorkspacePath(ctx.workspaceRoot, String(args.path ?? ""));
    if ("error" in resolved) return { ok: false, output: resolved.error };
    if (isLockedPath(resolved.relPath, ctx.lockedPaths)) {
        return {
            ok: false,
            output: `File '${resolved.relPath}' is a platform-locked template file and cannot be modified.`,
        };
    }
    const content = typeof args.content === "string" ? args.content : "";
    await writeWorkspaceFile(ctx, resolved.absPath, content);
    return { ok: true, output: `Wrote ${resolved.relPath} (${content.length} bytes).` };
}

async function handleFsPatchFile(
    ctx: ToolExecutionContext,
    args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
    const resolved = resolveSafeWorkspacePath(ctx.workspaceRoot, String(args.path ?? ""));
    if ("error" in resolved) return { ok: false, output: resolved.error };
    if (isLockedPath(resolved.relPath, ctx.lockedPaths)) {
        return {
            ok: false,
            output: `File '${resolved.relPath}' is a platform-locked template file and cannot be modified.`,
        };
    }
    const target = typeof args.target === "string" ? args.target : "";
    const replacement = typeof args.replacement === "string" ? args.replacement : "";
    if (!target) return { ok: false, output: "Patch target must be non-empty." };
    try {
        const current = await readWorkspaceFile(ctx, resolved.absPath);
        if (!current.includes(target)) {
            return { ok: false, output: `Target snippet not found in ${resolved.relPath}.` };
        }
        await writeWorkspaceFile(ctx, resolved.absPath, current.replace(target, replacement));
        return { ok: true, output: `Patched ${resolved.relPath}.` };
    } catch (error) {
        return { ok: false, output: error instanceof Error ? error.message : String(error) };
    }
}

async function handleFsDeleteFile(
    ctx: ToolExecutionContext,
    args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
    const resolved = resolveSafeWorkspacePath(ctx.workspaceRoot, String(args.path ?? ""));
    if ("error" in resolved) return { ok: false, output: resolved.error };
    if (isLockedPath(resolved.relPath, ctx.lockedPaths)) {
        return {
            ok: false,
            output: `File '${resolved.relPath}' is a platform-locked template file and cannot be deleted.`,
        };
    }
    if (ctx.sandboxProvider.deleteFiles) {
        await ctx.sandboxProvider.deleteFiles(ctx.sandboxId, [resolved.absPath]);
    } else {
        await ctx.sandboxProvider.exec(ctx.sandboxId, ["rm", "-f", resolved.absPath], {
            cwd: ctx.workspaceRoot,
        });
    }
    return { ok: true, output: `Deleted ${resolved.relPath}.` };
}

async function handleSandboxExec(
    ctx: ToolExecutionContext,
    args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
    const tokens = parseWhitelistedCommand(String(args.command ?? ""));
    if (!tokens) {
        return { ok: false, output: "Command rejected: not in the allowed command whitelist." };
    }
    const res = await ctx.sandboxProvider.exec(ctx.sandboxId, tokens, {
        cwd: ctx.workspaceRoot,
        timeoutMs: 60_000,
    });
    const combined = [res.stdout, res.stderr].filter(Boolean).join("\n").slice(0, 8000);
    return {
        ok: res.exitCode === 0,
        output: `exitCode=${res.exitCode}\n${combined}`.trim(),
    };
}

async function insertPlanArtifact(
    db: AppDatabase,
    projectId: bigint,
    operationId: bigint,
    contentJson: { summary: string; acceptanceCriteria: string[] },
): Promise<{ planPublicId: string; inputRevision: number }> {
    const sha256 = createHash("sha256").update(JSON.stringify(contentJson)).digest("hex");
    const [op] = await db
        .select({
            baseVersionId: projectOperations.baseVersionId,
            inputRevision: projectOperations.inputRevision,
        })
        .from(projectOperations)
        .where(eq(projectOperations.id, operationId))
        .limit(1);
    const existing = await db
        .select({ revision: artifacts.revision })
        .from(artifacts)
        .where(eq(artifacts.projectId, projectId));
    const nextRevision = existing.reduce((max, row) => Math.max(max, row.revision), 0) + 1;
    const planPublicId = nanoid(21);
    await db.insert(artifacts).values({
        publicId: planPublicId,
        projectId,
        logicalKey: `plan-${operationId.toString()}`,
        revision: nextRevision,
        kind: "plan",
        sourceOperationId: operationId,
        baseVersionId: op?.baseVersionId ?? null,
        inputRevision: op?.inputRevision ?? 1,
        contentJson,
        sha256,
    });
    return { planPublicId, inputRevision: op?.inputRevision ?? 1 };
}

export async function persistPlanApprovalRecords(
    db: AppDatabase,
    input: {
        readonly projectId: bigint;
        readonly operationId: bigint;
        readonly summary: string;
        readonly acceptanceCriteria: readonly string[];
    },
): Promise<{ planArtifactId: string; interactionId: string }> {
    const contentJson = {
        summary: input.summary,
        acceptanceCriteria: [...input.acceptanceCriteria],
    };
    const { planPublicId, inputRevision } = await insertPlanArtifact(
        db,
        input.projectId,
        input.operationId,
        contentJson,
    );
    const interactionPublicId = nanoid(21);
    await db.insert(operationInteractions).values({
        publicId: interactionPublicId,
        projectId: input.projectId,
        operationId: input.operationId,
        kind: "plan_approval",
        blockingScope: "operation",
        status: "pending",
        promptPayload: { ...contentJson, artifactId: planPublicId },
        bindingSnapshot: { planArtifactId: planPublicId, inputRevision },
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    return { planArtifactId: planPublicId, interactionId: interactionPublicId };
}

async function handleFinishPlan(
    ctx: ToolExecutionContext,
    args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
    const summary = String(args.summary ?? "").trim();
    if (!summary) return { ok: false, output: "Plan summary is required." };
    const criteria = Array.isArray(args.acceptanceCriteria)
        ? args.acceptanceCriteria.map((c) => String(c)).filter(Boolean)
        : [];
    const persisted =
        ctx.db && ctx.projectId && ctx.operationId
            ? await persistPlanApprovalRecords(ctx.db, {
                  projectId: ctx.projectId,
                  operationId: ctx.operationId,
                  summary,
                  acceptanceCriteria: criteria,
              })
            : undefined;
    return {
        ok: true,
        output: "Plan submitted for user approval.",
        finished: {
            kind: "plan",
            summary,
            acceptanceCriteria: criteria,
            planArtifactId: persisted?.planArtifactId,
            interactionId: persisted?.interactionId,
        },
    };
}

export async function executeToolCall(
    ctx: ToolExecutionContext,
    call: ToolCallRequest,
): Promise<ToolExecutionResult> {
    const args = call.parsedArguments ?? call.arguments ?? {};
    switch (call.name) {
        case "repo_list_files": {
            const sub = typeof args.subpath === "string" && args.subpath ? args.subpath : "";
            const target = sub ? resolveSafeWorkspacePath(ctx.workspaceRoot, sub) : null;
            if (target && "error" in target) return { ok: false, output: target.error };
            const files = await listWorkspaceFiles(
                ctx,
                target ? target.absPath : ctx.workspaceRoot,
            );
            return { ok: true, output: files.join("\n") || "(empty workspace)" };
        }
        case "repo_read_file":
            return handleRepoReadFile(ctx, args);
        case "repo_search":
            return handleRepoSearch(ctx, args);
        case "fs_write_file":
            return handleFsWriteFile(ctx, args);
        case "fs_patch_file":
            return handleFsPatchFile(ctx, args);
        case "fs_delete_file":
            return handleFsDeleteFile(ctx, args);
        case "sandbox_exec":
            return handleSandboxExec(ctx, args);
        case "finish_plan":
            return handleFinishPlan(ctx, args);
        case "finish_build": {
            const summary = String(args.summary ?? "Build implementation complete.").trim();
            return {
                ok: true,
                output: "Signaled build completion.",
                finished: { kind: "build", summary },
            };
        }
        default:
            return { ok: false, output: `Unknown tool: ${call.name}` };
    }
}
