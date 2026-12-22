import { useState } from "react";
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
        <div>
            <Button onClick={() => void start()} variant="secondary" disabled={!versionId || busy}>
                {busy ? t.common.loading : t.versions.exportCodeButton}
            </Button>
            {error ? (
                <p role="alert" className="text-sm">
                    {error}
                </p>
            ) : null}
        </div>
    );
}

function FilePreview({
    projectId,
    version,
    path,
}: {
    projectId: string;
    version: VersionRef;
    path: string;
}) {
    const { t } = useI18n();
    const file = useWorkspaceSourceFile(projectId, version, path);
    if (!path) return <p className="p-3 text-sm">{t.versions.selectFileHint}</p>;
    if (!file.data)
        return (
            <QueryFeedback
                error={file.error}
                pending={file.isPending}
                retry={() => void file.refetch()}
            />
        );
    if (file.data.binaryOrTooLarge) {
        return (
            <div className="space-y-3 p-3 text-sm">
                <p>{t.versions.binaryFileNotice}</p>
                {version.kind === "version" ? (
                    <ExportVersionButton projectId={projectId} versionId={version.id} />
                ) : null}
            </div>
        );
    }
    return (
        <pre className="overflow-auto whitespace-pre p-3 text-xs">
            <code>{file.data.content ?? ""}</code>
        </pre>
    );
}

export function SourcePane({ projectId, version }: { projectId: string; version: VersionRef }) {
    const { t } = useI18n();
    const [path, setPath] = useState("");
    const tree = useWorkspaceTree(projectId, version);
    if (!tree.data) {
        return (
            <QueryFeedback
                error={tree.error}
                pending={tree.isPending}
                retry={() => void tree.refetch()}
            />
        );
    }
    return (
        <div className="grid min-h-0 flex-1 lg:grid-cols-[minmax(9rem,1fr)_3fr] overflow-auto">
            <ul
                aria-label={t.versions.codeViewerTitle}
                className="overflow-auto border-[var(--border-default)] lg:border-r"
            >
                {tree.data.entries.map((entry) => (
                    <li key={entry.path}>
                        <button
                            type="button"
                            aria-pressed={entry.path === path}
                            onClick={() => setPath(entry.path)}
                            className="w-full px-3 py-1.5 text-left break-all text-xs hover:bg-[var(--bg-subtle)] aria-pressed:bg-[var(--bg-subtle)]"
                        >
                            {entry.path}
                        </button>
                    </li>
                ))}
            </ul>
            <FilePreview projectId={projectId} version={version} path={path} />
        </div>
    );
}
