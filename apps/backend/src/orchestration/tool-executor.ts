import path from "node:path";
import { and, eq } from "drizzle-orm";
import { memoryCategorySchema, type AgentRole, type SubmitMode } from "@app-builder/contracts";
import { queryProjectMemories } from "../domains/memory/memory-service.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import { agentToolCalls } from "../infrastructure/db/schema/index.js";
import type { SandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import type { ObjectStore } from "../infrastructure/storage/local-object-store.js";
import {
    beginTrackedToolCall,
    recordAgentToolCallBestEffort,
    redactSensitiveToolText,
    settleTrackedToolCall,
} from "./tool-persistence.js";

export { buildToolSchemas } from "./tool-schemas.js";
export {
    persistClarificationInteraction,
    persistPlanApprovalRecords,
    redactSensitiveToolText,
} from "./tool-persistence.js";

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

const TOOL_OUTPUT_LIMIT_BYTES = 16 * 1024;

export function boundedToolOutput(output: string, resultObjectKey?: string): string {
    const bytes = Buffer.from(output, "utf8");
    if (bytes.length <= TOOL_OUTPUT_LIMIT_BYTES) return output;
    const head = bytes.subarray(0, 7800).toString("utf8");
    const tail = bytes.subarray(-7800).toString("utf8");
    const reference = resultObjectKey
        ? ` Full raw output is available via tool_result_read with key ${resultObjectKey}.`
        : "";
    return `${head}\n[Tool output shortened for size; source code above is verbatim.${reference}]\n${tail}`;
}

export interface ToolExecutionContext {
    readonly sandboxProvider: SandboxProvider;
    readonly sandboxId: string;
    readonly workspaceRoot: string;
    readonly lockedPaths: ReadonlySet<string>;
    readonly mode: SubmitMode;
    readonly role: AgentRole;
    readonly db?: AppDatabase;
    readonly objectStore?: ObjectStore;
    readonly projectId?: bigint;
    readonly baseVersionId?: bigint | null;
    readonly operationId?: bigint;
    readonly runId?: bigint;
    readonly taskId?: bigint;
    readonly executionId?: bigint;
}

export interface ToolCallRequest {
    readonly id?: string;
    readonly name: string;
    readonly parsedArguments?: Record<string, unknown>;
    readonly arguments?: Record<string, unknown>;
}

export interface ToolFinishedSignal {
    readonly kind: "plan" | "build" | "clarification";
    readonly summary: string;
    readonly acceptanceCriteria?: readonly string[];
    readonly planArtifactId?: string;
    readonly interactionId?: string;
    readonly options?: readonly string[];
    readonly reason?: string;
    readonly acceptanceScript?: string;
}

export interface ToolExecutionResult {
    readonly ok: boolean;
    readonly output: string;
    readonly effectiveProgress?: boolean;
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

async function tryReadWorkspaceFile(
    ctx: ToolExecutionContext,
    absPath: string,
): Promise<string | undefined> {
    try {
        return await readWorkspaceFile(ctx, absPath);
    } catch {
        return undefined;
    }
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
    const before = await tryReadWorkspaceFile(ctx, resolved.absPath);
    await writeWorkspaceFile(ctx, resolved.absPath, content);
    return {
        ok: true,
        output: `Wrote ${resolved.relPath} (${content.length} bytes).`,
        effectiveProgress: before !== content,
    };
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
            return {
                ok: false,
                output: `Target snippet not found in ${resolved.relPath}. Re-read the latest file with repo_read_file and copy exact text including indentation and newlines, or use fs_write_file to rewrite the full file.`,
            };
        }
        const next = current.replace(target, replacement);
        await writeWorkspaceFile(ctx, resolved.absPath, next);
        return {
            ok: true,
            output: `Patched ${resolved.relPath}.`,
            effectiveProgress: next !== current,
        };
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
    const before = await tryReadWorkspaceFile(ctx, resolved.absPath);
    if (ctx.sandboxProvider.deleteFiles) {
        await ctx.sandboxProvider.deleteFiles(ctx.sandboxId, [resolved.absPath]);
    } else {
        await ctx.sandboxProvider.exec(ctx.sandboxId, ["rm", "-f", resolved.absPath], {
            cwd: ctx.workspaceRoot,
        });
    }
    return {
        ok: true,
        output: `Deleted ${resolved.relPath}.`,
        effectiveProgress: before !== undefined,
    };
}

async function handleSandboxExec(
    ctx: ToolExecutionContext,
    args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
    const tokens = parseWhitelistedCommand(String(args.command ?? ""));
    if (!tokens) {
        return {
            ok: false,
            output: `Command rejected: not in the allowed command whitelist. Allowed prefixes: ${ALLOWED_EXEC_PREFIXES.map((p) => p.join(" ")).join(", ")}. Shell operators (&&, |, >, ;, $) are forbidden. Use repo_read_file or repo_list_files to read files.`,
        };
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

async function handleRequestClarification(
    _ctx: ToolExecutionContext,
    args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
    const question = String(args.question ?? "").trim();
    if (!question) return { ok: false, output: "Clarification question is required." };
    const options = Array.isArray(args.options)
        ? args.options.map((o) => String(o).trim()).filter(Boolean)
        : undefined;
    const reason =
        typeof args.reason === "string" && args.reason.trim() ? args.reason.trim() : undefined;
    return {
        ok: true,
        output: "Clarification requested.",
        finished: { kind: "clarification", summary: question, options, reason },
    };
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
    void ctx;
    return {
        ok: true,
        output: "Plan submitted for user approval.",
        finished: { kind: "plan", summary, acceptanceCriteria: criteria },
    };
}

const MAX_TOOL_RESULT_CHUNK = 6000;

export async function handleToolResultRead(
    ctx: ToolExecutionContext,
    args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
    const key = typeof args.resultObjectKey === "string" ? args.resultObjectKey.trim() : "";
    if (!key) return { ok: false, output: "resultObjectKey is required." };
    if (!ctx.db || !ctx.operationId || !ctx.objectStore) {
        return { ok: false, output: "Externalized tool results are unavailable." };
    }
    const [ref] = await ctx.db
        .select({ toolName: agentToolCalls.toolName })
        .from(agentToolCalls)
        .where(
            and(
                eq(agentToolCalls.operationId, ctx.operationId),
                eq(agentToolCalls.resultObjectKey, key),
            ),
        )
        .limit(1);
    if (!ref) {
        return { ok: false, output: "The tool result does not belong to this operation." };
    }
    let content: string;
    try {
        content = (await ctx.objectStore.get(key)).toString("utf8");
    } catch {
        return { ok: false, output: "The tool result is no longer available." };
    }
    const requestedOffset = Number(args.offset ?? 0);
    const requestedLimit = Number(args.limit ?? MAX_TOOL_RESULT_CHUNK);
    const offset = Number.isFinite(requestedOffset) ? Math.max(0, Math.trunc(requestedOffset)) : 0;
    const limit = Number.isFinite(requestedLimit)
        ? Math.min(MAX_TOOL_RESULT_CHUNK, Math.max(1, Math.trunc(requestedLimit)))
        : MAX_TOOL_RESULT_CHUNK;
    let chunk = content.slice(offset, offset + limit);
    const buildPage = (contentChunk: string) =>
        JSON.stringify({
            toolName: ref.toolName,
            totalCharacters: content.length,
            offset,
            nextOffset:
                offset + contentChunk.length < content.length ? offset + contentChunk.length : null,
            content: contentChunk,
        });
    let output = buildPage(chunk);
    while (Buffer.byteLength(output, "utf8") > 15 * 1024 && chunk.length > 1) {
        let nextLength = Math.max(1, Math.floor(chunk.length * 0.75));
        while (
            nextLength > 1 &&
            chunk.charCodeAt(nextLength - 1) >= 0xd800 &&
            chunk.charCodeAt(nextLength - 1) <= 0xdbff
        ) {
            nextLength -= 1;
        }
        chunk = chunk.slice(0, nextLength);
        output = buildPage(chunk);
    }
    return {
        ok: true,
        output,
    };
}

async function dispatchToolCall(
    ctx: ToolExecutionContext,
    name: string,
    args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
    switch (name) {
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
        case "tool_result_read":
            return handleToolResultRead(ctx, args);
        case "memory_query": {
            if (!ctx.db || ctx.projectId === undefined) {
                return { ok: false, output: "Project memory context is unavailable." };
            }
            const parsedCategory =
                args.category !== undefined ? memoryCategorySchema.safeParse(args.category) : null;
            if (parsedCategory && !parsedCategory.success) {
                return { ok: false, output: `Invalid memory category: ${String(args.category)}` };
            }
            const results = await queryProjectMemories(ctx.db, {
                projectId: ctx.projectId,
                baseVersionId: ctx.baseVersionId ?? null,
                query: typeof args.query === "string" ? args.query : undefined,
                category: parsedCategory?.success ? parsedCategory.data : undefined,
                limit: typeof args.limit === "number" ? args.limit : undefined,
            });
            if (results.length === 0) {
                return { ok: true, output: "No matching lineage project memories found." };
            }
            return {
                ok: true,
                output: results
                    .map((item) => `[${item.category}/${item.sourceType}] ${item.content}`)
                    .join("\n"),
            };
        }
        case "request_clarification":
            return handleRequestClarification(ctx, args);
        case "finish_plan":
            return handleFinishPlan(ctx, args);
        case "finish_build": {
            const summary = String(args.summary ?? "Build implementation complete.").trim();
            if (
                typeof args.acceptanceScript === "string" &&
                args.acceptanceScript.length > 30_000
            ) {
                return {
                    ok: false,
                    output: "acceptanceScript exceeds the 30,000 character limit.",
                };
            }
            const acceptanceScript =
                typeof args.acceptanceScript === "string" && args.acceptanceScript.trim()
                    ? args.acceptanceScript
                    : undefined;
            return {
                ok: true,
                output: "Signaled build completion.",
                finished: {
                    kind: "build",
                    summary,
                    ...(acceptanceScript ? { acceptanceScript } : {}),
                },
            };
        }
        default:
            return { ok: false, output: `Unknown tool: ${name}` };
    }
}

export async function executeToolCall(
    ctx: ToolExecutionContext,
    call: ToolCallRequest,
): Promise<ToolExecutionResult> {
    const args = call.parsedArguments ?? call.arguments ?? {};
    if (ctx.db && ctx.operationId && ctx.taskId && ctx.executionId) {
        return executeTrackedToolCall(ctx, call, args);
    }
    const startedAt = Date.now();
    const result = await dispatchToolCall(ctx, call.name, args);
    await recordAgentToolCallBestEffort({
        db: ctx.db,
        operationId: ctx.operationId,
        runId: ctx.runId,
        taskId: ctx.taskId,
        executionId: ctx.executionId,
        toolName: call.name,
        modelToolCallId: call.id,
        args,
        ok: result.ok,
        outputPreview: redactSensitiveToolText(result.output),
        durationMs: Date.now() - startedAt,
    });
    return { ...result, output: boundedToolOutput(result.output) };
}

async function executeTrackedToolCall(
    ctx: ToolExecutionContext,
    call: ToolCallRequest,
    args: Record<string, unknown>,
): Promise<ToolExecutionResult> {
    const startedAt = Date.now();
    const db = ctx.db!;
    const id = await beginTrackedToolCall(db, {
        operationId: ctx.operationId!,
        taskId: ctx.taskId!,
        executionId: ctx.executionId!,
        modelToolCallId: call.id,
        toolName: call.name,
        args,
    });
    const tracked = await dispatchToolCall(ctx, call.name, args).catch(async (error: unknown) => {
        await settleTrackedToolCall(db, id, "unknown", Date.now() - startedAt, {
            preview: redactSensitiveToolText(
                error instanceof Error ? error.message : String(error),
            ).slice(0, 600),
        });
        throw error;
    });
    const redactedPreview = redactSensitiveToolText(tracked.output);
    const resultObjectKey =
        Buffer.byteLength(tracked.output, "utf8") > TOOL_OUTPUT_LIMIT_BYTES && ctx.objectStore
            ? await ctx.objectStore
                  .put(
                      Buffer.from(tracked.output, "utf8"),
                      `tool-results/${ctx.operationId ?? "unknown"}/${id.toString()}`,
                  )
                  .catch(() => undefined)
            : undefined;
    await settleTrackedToolCall(
        db,
        id,
        tracked.ok ? "succeeded" : "failed",
        Date.now() - startedAt,
        {
            preview: tracked.ok ? redactedPreview.slice(0, 240) : redactedPreview.slice(-600),
            resultObjectKey,
        },
    );
    return { ...tracked, output: boundedToolOutput(tracked.output, resultObjectKey) };
}
