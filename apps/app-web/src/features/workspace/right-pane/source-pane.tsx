import { useMemo, useState } from "react";
import {
    Check,
    ChevronDown,
    ChevronRight,
    Copy,
    Download,
    FileCode2,
    Folder,
    FolderOpen,
} from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { errorCode } from "../../../lib/error-messages.js";
import { apiDownload } from "../../../lib/api-transfer.js";
import { QueryFeedback } from "./query-feedback.js";
import {
    useWorkspaceSourceFile,
    useWorkspaceTree,
    workspaceProjectPath,
    type VersionRef,
} from "./version-queries.js";

interface TreeNode {
    name: string;
    path: string;
    isDir: boolean;
    children: TreeNode[];
}

function insertPath(root: TreeNode[], fullPath: string): void {
    const parts = fullPath.split("/").filter(Boolean);
    let level = root;
    let prefix = "";
    for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i]!;
        prefix = prefix ? `${prefix}/${part}` : part;
        const isDir = i < parts.length - 1;
        let node = level.find((item) => item.name === part && item.isDir === isDir);
        if (!node) {
            node = { name: part, path: prefix, isDir, children: [] };
            level.push(node);
        }
        level = node.children;
    }
}

function sortTree(nodes: TreeNode[]): TreeNode[] {
    nodes.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    for (const node of nodes) {
        if (node.children.length) sortTree(node.children);
    }
    return nodes;
}

function buildFileTree(paths: readonly string[]): TreeNode[] {
    const root: TreeNode[] = [];
    for (const p of paths) insertPath(root, p);
    return sortTree(root);
}

export function ExportVersionButton({
    projectId,
    versionId,
}: {
    projectId: string;
    versionId: string;
}) {
    const { t } = useI18n();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const start = async () => {
        setError(null);
        setBusy(true);
        try {
            await apiDownload(
                `${workspaceProjectPath(projectId)}/versions/${encodeURIComponent(versionId)}/export`,
                { method: "POST" },
            );
        } catch (cause) {
            setError(t.errors[errorCode(cause) ?? "INTERNAL_ERROR"]);
        } finally {
            setBusy(false);
        }
    };
    return (
        <div className="flex items-center gap-2">
            <Button
                size="xs"
                onClick={() => void start()}
                variant="secondary"
                disabled={!versionId || busy}
            >
                <Download className="h-3 w-3" />
                <span>{busy ? t.common.loading : t.versions.exportCodeButton}</span>
            </Button>
            {error ? (
                <p role="alert" className="text-xs text-[var(--danger)]">
                    {error}
                </p>
            ) : null}
        </div>
    );
}

function CodeLines({ content }: { content: string }) {
    const lines = content.split("\n");
    return (
        <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg-surface)] py-2 font-mono text-[12px] leading-6">
            <table className="w-full border-collapse">
                <tbody>
                    {lines.map((line, idx) => (
                        <tr key={idx} className="hover:bg-[var(--bg-subtle)]/40">
                            <td className="w-10 select-none pr-3 pl-3 text-right align-top text-[11px] text-[var(--text-muted)]/70">
                                {idx + 1}
                            </td>
                            <td className="whitespace-pre pr-4 text-[var(--text-primary)]">
                                {line || " "}
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

function FileHeaderBar({ path, content }: { path: string; content: string }) {
    const { t } = useI18n();
    const [copied, setCopied] = useState(false);
    const copy = async () => {
        await navigator.clipboard?.writeText(content).catch(() => {});
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
    };
    return (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-subtle)]/50 px-3 py-1.5">
            <span className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-[var(--text-secondary)]">
                <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <span className="truncate">{path}</span>
            </span>
            <Button size="xs" variant="ghost" onClick={() => void copy()}>
                {copied ? (
                    <Check className="h-3 w-3 text-[var(--success)]" />
                ) : (
                    <Copy className="h-3 w-3" />
                )}
                <span>{copied ? t.common.copied : t.common.copy}</span>
            </Button>
        </div>
    );
}

function FilePreview(props: { projectId: string; version: VersionRef; path: string }) {
    const { projectId, version, path } = props;
    const { t } = useI18n();
    const file = useWorkspaceSourceFile(projectId, version, path);
    if (!path) {
        return (
            <div className="flex h-full items-center justify-center p-6 text-xs text-[var(--text-muted)]">
                {t.versions.selectFileHint}
            </div>
        );
    }
    if (!file.data) {
        return (
            <QueryFeedback
                error={file.error}
                pending={file.isPending}
                retry={() => void file.refetch()}
            />
        );
    }
    if (file.data.binaryOrTooLarge) {
        return (
            <div className="space-y-3 p-4 text-xs text-[var(--text-secondary)]">
                <p>{t.versions.binaryFileNotice}</p>
                {version.kind === "version" ? (
                    <ExportVersionButton projectId={projectId} versionId={version.id} />
                ) : null}
            </div>
        );
    }
    const content = file.data.content ?? "";
    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg-surface)]">
            <FileHeaderBar path={path} content={content} />
            <CodeLines content={content} />
        </div>
    );
}

interface TreeListProps {
    nodes: readonly TreeNode[];
    depth: number;
    activePath: string;
    collapsed: ReadonlySet<string>;
    onToggleDir: (dirPath: string) => void;
    onSelectFile: (filePath: string) => void;
}

function DirTreeRow({ node, props }: { node: TreeNode; props: Omit<TreeListProps, "nodes"> }) {
    const isClosed = props.collapsed.has(node.path);
    return (
        <li>
            <button
                type="button"
                style={{ paddingLeft: `${props.depth * 12 + 8}px` }}
                onClick={() => props.onToggleDir(node.path)}
                className="flex w-full items-center gap-1 rounded-md py-1 pr-2 text-left font-mono text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
            >
                {isClosed ? (
                    <ChevronRight className="h-3 w-3 shrink-0 opacity-60" />
                ) : (
                    <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
                )}
                {isClosed ? (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                ) : (
                    <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                )}
                <span className="truncate">{node.name}</span>
            </button>
            {!isClosed ? (
                <ul>
                    <FileTreeItems {...props} nodes={node.children} depth={props.depth + 1} />
                </ul>
            ) : null}
        </li>
    );
}

function FileTreeRow({ node, props }: { node: TreeNode; props: Omit<TreeListProps, "nodes"> }) {
    if (node.isDir) return <DirTreeRow node={node} props={props} />;
    const selected = node.path === props.activePath;
    return (
        <li>
            <button
                type="button"
                style={{ paddingLeft: `${props.depth * 12 + 8}px` }}
                aria-pressed={selected}
                onClick={() => props.onSelectFile(node.path)}
                className={`flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left font-mono text-[11px] transition-colors cursor-pointer ${
                    selected
                        ? "bg-[var(--accent-subtle)] font-medium text-[var(--accent)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                }`}
            >
                <FileCode2 className="ml-3 h-3.5 w-3.5 shrink-0 opacity-70" />
                <span className="truncate">{node.name}</span>
            </button>
        </li>
    );
}

function FileTreeItems(props: TreeListProps) {
    return (
        <>
            {props.nodes.map((node) => (
                <FileTreeRow key={node.path} node={node} props={props} />
            ))}
        </>
    );
}

export function SourcePane({ projectId, version }: { projectId: string; version: VersionRef }) {
    const { t } = useI18n();
    const [path, setPath] = useState("");
    const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
    const tree = useWorkspaceTree(projectId, version);
    const nodes = useMemo(
        () => buildFileTree((tree.data?.entries ?? []).map((e) => e.path)),
        [tree.data?.entries],
    );
    if (!tree.data) {
        return (
            <QueryFeedback
                error={tree.error}
                pending={tree.isPending}
                retry={() => void tree.refetch()}
            />
        );
    }
    const activePath = path || tree.data.entries[0]?.path || "";
    const toggleDir = (dirPath: string) => {
        setCollapsed((prev) => {
            const next = new Set(prev);
            if (next.has(dirPath)) next.delete(dirPath);
            else next.add(dirPath);
            return next;
        });
    };
    return (
        <div className="grid min-h-0 flex-1 overflow-hidden sm:grid-cols-[13.5rem_1fr]">
            <ul
                aria-label={t.versions.codeViewerTitle}
                className="max-h-48 overflow-auto border-b border-[var(--border-default)] bg-[var(--bg-canvas)] p-1.5 sm:max-h-none sm:border-b-0 sm:border-r"
            >
                <FileTreeItems
                    nodes={nodes}
                    depth={0}
                    activePath={activePath}
                    collapsed={collapsed}
                    onToggleDir={toggleDir}
                    onSelectFile={setPath}
                />
            </ul>
            <FilePreview projectId={projectId} version={version} path={activePath} />
        </div>
    );
}
