import { useState } from "react";
import { Download, Eye, FileCode2, GitBranch, RotateCcw } from "lucide-react";
import { useI18n } from "../../i18n/i18n-context.js";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { Card } from "../../components/ui/card.js";
import type { CodeFileNode, WorkspaceVersionItem } from "./types/workspace-model.js";

function CodeTreeHeader(props: {
    treeKind: "candidate" | "committed";
    exportNotice: string | null;
    onSwitchTree: (next: "candidate" | "committed") => void;
    onExport: () => void;
}) {
    const { t } = useI18n();

    return (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2.5">
            <div className="inline-flex rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-0.5">
                <button
                    type="button"
                    onClick={() => props.onSwitchTree("candidate")}
                    className={`rounded-md px-3 py-1 text-xs font-medium cursor-pointer ${
                        props.treeKind === "candidate"
                            ? "bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs"
                            : "text-[var(--text-secondary)]"
                    }`}
                >
                    {t.versions.candidateTreeLabel}
                </button>
                <button
                    type="button"
                    onClick={() => props.onSwitchTree("committed")}
                    className={`rounded-md px-3 py-1 text-xs font-medium cursor-pointer ${
                        props.treeKind === "committed"
                            ? "bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs"
                            : "text-[var(--text-secondary)]"
                    }`}
                >
                    {t.versions.committedTreeLabel}
                </button>
            </div>
            <div className="flex items-center gap-2">
                {props.exportNotice ? <Badge tone="success">{props.exportNotice}</Badge> : null}
                <Button
                    variant="secondary"
                    onClick={props.onExport}
                    className="px-3 py-1.5 text-xs"
                >
                    <Download className="h-3.5 w-3.5" />
                    <span>{t.versions.exportCodeButton}</span>
                </Button>
            </div>
        </div>
    );
}

function CodeFileContent(props: {
    activeFile: CodeFileNode | null;
    treeKind: "candidate" | "committed";
}) {
    const { t } = useI18n();
    if (!props.activeFile) {
        return <p className="text-sm text-[var(--text-muted)]">{t.versions.selectFileHint}</p>;
    }
    return (
        <Card className="p-4">
            <div className="mb-2 flex items-center justify-between border-b border-[var(--border-default)] pb-2">
                <span className="font-mono text-xs font-medium text-[var(--text-primary)]">
                    {props.activeFile.path}
                </span>
                <Badge tone={props.treeKind === "candidate" ? "info" : "neutral"}>
                    {props.treeKind === "candidate"
                        ? t.versions.candidateBadge
                        : t.versions.committedBadge}
                </Badge>
            </div>
            <pre className="overflow-x-auto font-mono text-xs leading-relaxed text-[var(--text-primary)]">
                <code>{props.activeFile.content}</code>
            </pre>
        </Card>
    );
}

export interface CodeTreeViewerProps {
    candidateFiles: CodeFileNode[];
    committedFiles: CodeFileNode[];
    onExport: () => void;
    exportNotice: string | null;
}

export function CodeTreeViewer(props: CodeTreeViewerProps) {
    const [treeKind, setTreeKind] = useState<"candidate" | "committed">("candidate");
    const files = treeKind === "candidate" ? props.candidateFiles : props.committedFiles;
    const [selectedPath, setSelectedPath] = useState<string>(files[0]?.path ?? "");
    const activeFile = files.find((item) => item.path === selectedPath) ?? files[0] ?? null;

    function handleSwitchTree(next: "candidate" | "committed") {
        setTreeKind(next);
        const nextFiles = next === "candidate" ? props.candidateFiles : props.committedFiles;
        setSelectedPath(nextFiles[0]?.path ?? "");
    }

    return (
        <div className="flex h-full flex-col bg-[var(--bg-canvas)]">
            <CodeTreeHeader
                treeKind={treeKind}
                exportNotice={props.exportNotice}
                onSwitchTree={handleSwitchTree}
                onExport={props.onExport}
            />
            <div className="grid flex-1 grid-cols-1 md:grid-cols-[240px_1fr] overflow-hidden">
                <div className="border-r border-[var(--border-default)] bg-[var(--bg-surface)] p-3 space-y-1 overflow-y-auto">
                    {files.map((file) => (
                        <button
                            key={file.path}
                            type="button"
                            onClick={() => setSelectedPath(file.path)}
                            className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left font-mono text-xs cursor-pointer ${
                                activeFile?.path === file.path
                                    ? "bg-[var(--accent-subtle)] text-[var(--accent)] font-medium"
                                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                            }`}
                        >
                            <FileCode2 className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">{file.path}</span>
                        </button>
                    ))}
                </div>
                <div className="overflow-auto p-4">
                    <CodeFileContent activeFile={activeFile} treeKind={treeKind} />
                </div>
            </div>
        </div>
    );
}

function VersionRowCard(props: {
    version: WorkspaceVersionItem;
    onPreview: () => void;
    onRestore: () => void;
}) {
    const { t } = useI18n();
    const ver = props.version;

    return (
        <Card className="p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
                <div className="flex items-center gap-2">
                    <GitBranch className="h-4 w-4 text-[var(--accent)]" />
                    <span className="font-mono text-sm font-semibold text-[var(--text-primary)]">
                        V{ver.versionNumber}
                    </span>
                    {ver.isCurrent ? <Badge tone="success">{t.versions.currentBadge}</Badge> : null}
                    <span className="text-xs text-[var(--text-muted)]">
                        {ver.filesChanged} {t.versions.filesCountLabel}
                    </span>
                </div>
                <p className="text-sm text-[var(--text-secondary)]">{ver.summary}</p>
            </div>
            <div className="flex items-center gap-2">
                <Button
                    variant="secondary"
                    onClick={props.onPreview}
                    className="px-3 py-1.5 text-xs"
                >
                    <Eye className="h-3.5 w-3.5" />
                    <span>{t.versions.previewButton}</span>
                </Button>
                {!ver.isCurrent ? (
                    <Button
                        variant="primary"
                        onClick={props.onRestore}
                        className="px-3 py-1.5 text-xs"
                    >
                        <RotateCcw className="h-3.5 w-3.5" />
                        <span>{t.versions.restoreButton}</span>
                    </Button>
                ) : null}
            </div>
        </Card>
    );
}

export interface VersionsTimelineProps {
    versions: WorkspaceVersionItem[];
    onPreviewVersion: (versionNumber: number) => void;
    onRestoreVersion: (version: WorkspaceVersionItem) => void;
    onExport: () => void;
}

export function VersionsTimelinePane(props: VersionsTimelineProps) {
    const { t } = useI18n();

    return (
        <div className="h-full overflow-y-auto bg-[var(--bg-canvas)] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <h2 className="text-base font-semibold text-[var(--text-primary)]">
                        {t.versions.historyTitle}
                    </h2>
                    <p className="text-xs text-[var(--text-muted)]">
                        {t.versions.restoreConfirmHint}
                    </p>
                </div>
                <Button
                    variant="secondary"
                    onClick={props.onExport}
                    className="px-3 py-1.5 text-xs"
                >
                    <Download className="h-3.5 w-3.5" />
                    <span>{t.versions.exportCodeButton}</span>
                </Button>
            </div>
            <div className="space-y-3">
                {props.versions.map((ver) => (
                    <VersionRowCard
                        key={ver.id}
                        version={ver}
                        onPreview={() => props.onPreviewVersion(ver.versionNumber)}
                        onRestore={() => props.onRestoreVersion(ver)}
                    />
                ))}
            </div>
        </div>
    );
}
