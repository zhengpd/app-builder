import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import ts from "typescript";

const execFileAsync = promisify(execFile);

function resolveGitBinary(): string {
    if (process.env.GIT_BIN) {
        return process.env.GIT_BIN;
    }
    for (const candidate of ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"]) {
        if (existsSync(candidate)) {
            return candidate;
        }
    }
    return "git";
}

const GIT_BIN = resolveGitBinary();

const SQLITE_FILE_RE = /(?:^|\/)[^/]+\.(?:db|sqlite|sqlite3|db-wal|db-shm|db-journal)$/i;
const MEDIA_VIDEO_RE = /^public\/media\/[^/]+\.(?:mp4|webm|mov)$/i;
const ENV_SECRET_RE = /(?:^|\/)\.env(?:\.[^/]+)?$/i;
const CODE_EXT_RE = /\.(?:tsx|jsx|ts|js|mts|cts|mjs|cjs)$/i;
const HTML_EXT_RE = /\.html?$/i;
const VISUAL_EDIT_BRIDGE_SCRIPT_RE =
    /\s*<script[^>]*src=["']\/__ab\/visual-edit-bridge\.js["'][^>]*><\/script>\r?\n?/gi;

export interface BareRepoFileEntry {
    readonly path: string;
    readonly content: string;
}

export interface CommitFilesOptions {
    readonly repoDir: string;
    readonly ref?: string;
    readonly message: string;
    readonly authorName?: string;
    readonly authorEmail?: string;
    readonly files: readonly BareRepoFileEntry[];
}

export interface CommitFilesResult {
    readonly commitSha: string;
    readonly ref: string;
    readonly committedFiles: readonly string[];
    readonly excludedFiles: readonly string[];
}

export interface ExportCleanProjectOptions {
    readonly repoDir: string;
    readonly ref?: string;
    readonly targetDir?: string;
}

export interface ExportCleanProjectResult {
    readonly files: Readonly<Record<string, string>>;
    readonly exportedPaths: readonly string[];
    readonly excludedPaths: readonly string[];
    readonly strippedPaths: readonly string[];
}

function normalizeRepoPath(rawPath: string): string {
    const normalized = path.posix.normalize(rawPath.replaceAll("\\", "/")).replace(/^\/+/, "");
    if (
        !normalized ||
        normalized === "." ||
        normalized.startsWith("../") ||
        normalized.includes("/../")
    ) {
        throw new Error(`Invalid repository file path: ${rawPath}`);
    }
    return normalized;
}

export function isExcludedProjectPath(rawPath: string): boolean {
    const rel = rawPath.replaceAll("\\", "/").replace(/^\/+/, "");
    if (rel === ".git" || rel.startsWith(".git/") || rel.startsWith("node_modules/")) {
        return true;
    }
    if (
        rel === "data" ||
        rel.startsWith("data/") ||
        rel === "uploads" ||
        rel.startsWith("uploads/")
    ) {
        return true;
    }
    if (rel.includes("/data/uploads/") || rel.endsWith("/data/uploads")) {
        return true;
    }
    if (SQLITE_FILE_RE.test(rel) || MEDIA_VIDEO_RE.test(rel)) {
        return true;
    }
    if (ENV_SECRET_RE.test(rel) && !rel.endsWith(".env.example")) {
        return true;
    }
    return false;
}

function stripJsxSourceAttributes(content: string, filePath: string): string {
    const scriptKind = /\.(?:tsx|jsx)$/.test(filePath) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const source = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind);
    const ranges: Array<{ start: number; end: number }> = [];
    const visit = (node: ts.Node): void => {
        if (ts.isJsxAttribute(node) && node.name.getText(source) === "data-ab-source") {
            let start = node.getStart(source);
            while (start > 0 && (content[start - 1] === " " || content[start - 1] === "\t"))
                start -= 1;
            ranges.push({ start, end: node.getEnd() });
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    for (const range of ranges.reverse()) {
        content = content.slice(0, range.start) + content.slice(range.end);
    }
    return content;
}

export function stripPreviewInstrumentation(filePath: string, content: string): string {
    if (HTML_EXT_RE.test(filePath)) return content.replace(VISUAL_EDIT_BRIDGE_SCRIPT_RE, "");
    if (CODE_EXT_RE.test(filePath)) return stripJsxSourceAttributes(content, filePath);
    return content;
}

function buildIsolatedGitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return {
        PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        ...extra,
    };
}

async function runGit(
    repoDir: string,
    args: readonly string[],
    env?: NodeJS.ProcessEnv,
): Promise<string> {
    const { stdout } = await execFileAsync(GIT_BIN, ["--git-dir", repoDir, ...args], {
        env: buildIsolatedGitEnv(env),
        maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
}

async function resolveParentCommit(repoDir: string, ref: string): Promise<string | null> {
    try {
        const sha = await runGit(repoDir, ["rev-parse", "--verify", "--quiet", ref]);
        return sha.trim() || null;
    } catch {
        return null;
    }
}

export async function initBareRepo(repoDir: string): Promise<void> {
    await mkdir(repoDir, { recursive: true });
    await execFileAsync(GIT_BIN, ["init", "--bare", "--initial-branch=main", repoDir], {
        env: buildIsolatedGitEnv(),
    });
}

async function hashFileToBlob(repoDir: string, filePath: string): Promise<string> {
    const stdout = await runGit(repoDir, ["hash-object", "-w", filePath]);
    return stdout.trim();
}

export async function commitFilesToRef(options: CommitFilesOptions): Promise<CommitFilesResult> {
    const ref = options.ref ?? "refs/heads/main";
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "ab-git-commit-"));
    const indexFile = path.join(tempDir, "index");
    const committedFiles: string[] = [];
    const excludedFiles: string[] = [];
    try {
        for (const entry of options.files) {
            const relPath = normalizeRepoPath(entry.path);
            if (isExcludedProjectPath(relPath)) {
                excludedFiles.push(relPath);
                continue;
            }
            const blobTmp = path.join(tempDir, `blob-${committedFiles.length}`);
            await writeFile(blobTmp, entry.content, "utf8");
            const blobSha = await hashFileToBlob(options.repoDir, blobTmp);
            await runGit(
                options.repoDir,
                ["update-index", "--add", "--cacheinfo", `100644,${blobSha},${relPath}`],
                { GIT_INDEX_FILE: indexFile },
            );
            committedFiles.push(relPath);
        }
        const treeSha = (
            await runGit(options.repoDir, ["write-tree"], { GIT_INDEX_FILE: indexFile })
        ).trim();
        const parentSha = await resolveParentCommit(options.repoDir, ref);
        const commitArgs = ["commit-tree", treeSha, "-m", options.message];
        if (parentSha) {
            commitArgs.push("-p", parentSha);
        }
        const commitSha = (
            await runGit(options.repoDir, commitArgs, {
                GIT_AUTHOR_NAME: options.authorName ?? "App Builder",
                GIT_AUTHOR_EMAIL: options.authorEmail ?? "builder@app-builder.local",
                GIT_COMMITTER_NAME: options.authorName ?? "App Builder",
                GIT_COMMITTER_EMAIL: options.authorEmail ?? "builder@app-builder.local",
            })
        ).trim();
        await runGit(options.repoDir, ["update-ref", ref, commitSha]);
        return { commitSha, ref, committedFiles, excludedFiles };
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
}

export async function deleteRefIfMatches(
    repoDir: string,
    ref: string,
    expectedOid: string,
): Promise<void> {
    if (!/^refs\/app-builder\/checkpoints\/[\w-]+\/[\w-]+$/.test(ref)) {
        throw new Error("Invalid workspace checkpoint reference.");
    }
    if ((await resolveParentCommit(repoDir, ref)) === null) return;
    await runGit(repoDir, ["update-ref", "-d", ref, expectedOid]);
}

export async function listTree(
    repoDir: string,
    ref = "refs/heads/main",
): Promise<readonly string[]> {
    const stdout = await runGit(repoDir, ["ls-tree", "-r", "--name-only", ref]);
    return stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
}

export async function readFileContent(
    repoDir: string,
    ref: string,
    filePath: string,
): Promise<string> {
    const relPath = normalizeRepoPath(filePath);
    return runGit(repoDir, ["show", `${ref}:${relPath}`]);
}

export async function readProjectTree(
    repoDir: string,
    ref: string,
): Promise<{ files: Record<string, string>; excludedPaths: string[] }> {
    const paths = await listTree(repoDir, ref);
    const files: Record<string, string> = {};
    const excludedPaths: string[] = [];
    for (const relPath of paths) {
        if (isExcludedProjectPath(relPath)) {
            excludedPaths.push(relPath);
            continue;
        }
        files[relPath] = await readFileContent(repoDir, ref, relPath);
    }
    return { files, excludedPaths };
}

export async function exportCleanProject(
    options: ExportCleanProjectOptions,
): Promise<ExportCleanProjectResult> {
    const ref = options.ref ?? "refs/heads/main";
    const tree = await readProjectTree(options.repoDir, ref);
    const files: Record<string, string> = {};
    const exportedPaths: string[] = [];
    const strippedPaths: string[] = [];
    for (const relPath of Object.keys(tree.files)) {
        const raw = tree.files[relPath]!;
        const cleaned = stripPreviewInstrumentation(relPath, raw);
        if (cleaned !== raw) strippedPaths.push(relPath);
        files[relPath] = cleaned;
        exportedPaths.push(relPath);
        if (options.targetDir) {
            const outputPath = path.join(options.targetDir, relPath);
            await mkdir(path.dirname(outputPath), { recursive: true });
            await writeFile(outputPath, cleaned, "utf8");
        }
    }
    return {
        files,
        exportedPaths,
        excludedPaths: tree.excludedPaths,
        strippedPaths,
    };
}

export interface TreeEntryWithSize {
    readonly path: string;
    readonly sizeBytes: number | null;
}

export async function listTreeWithSizes(
    repoDir: string,
    ref = "refs/heads/main",
): Promise<readonly TreeEntryWithSize[]> {
    const stdout = await runGit(repoDir, ["ls-tree", "-r", "-l", ref]);
    const entries: TreeEntryWithSize[] = [];
    for (const line of stdout.split("\n")) {
        const match = line.match(/^\S+\s+blob\s+\S+\s+(\S+)\t(.+)$/);
        if (!match) {
            continue;
        }
        const rawSize = match[1]!;
        entries.push({
            path: match[2]!,
            sizeBytes: rawSize === "-" ? null : Number(rawSize),
        });
    }
    return entries;
}

export interface RefDiffFile {
    readonly path: string;
    readonly changeType: "added" | "modified" | "deleted" | "renamed";
    readonly patch: string | null;
}

const MAX_PATCH_BYTES = 64 * 1024;

export async function diffRefs(
    repoDir: string,
    fromRef: string,
    toRef: string,
): Promise<readonly RefDiffFile[]> {
    const nameStatus = await runGit(repoDir, [
        "diff",
        "--no-color",
        "--name-status",
        "-M",
        fromRef,
        toRef,
    ]);
    const files: RefDiffFile[] = [];
    for (const line of nameStatus.split("\n")) {
        const parts = line.trim().split("\t");
        if (parts.length < 2) {
            continue;
        }
        const code = parts[0]![0]!;
        const filePath = parts[parts.length - 1]!;
        const changeType =
            code === "A"
                ? "added"
                : code === "D"
                  ? "deleted"
                  : code === "R"
                    ? "renamed"
                    : "modified";
        let patch: string | null = null;
        try {
            const raw = await runGit(repoDir, [
                "diff",
                "--no-color",
                "-M",
                "--unified=3",
                fromRef,
                toRef,
                "--",
                filePath,
            ]);
            patch = raw.length > MAX_PATCH_BYTES ? null : raw;
        } catch {
            patch = null;
        }
        files.push({ path: filePath, changeType, patch });
    }
    return files;
}

export async function refExists(repoDir: string, ref: string): Promise<boolean> {
    return (await resolveParentCommit(repoDir, ref)) !== null;
}
