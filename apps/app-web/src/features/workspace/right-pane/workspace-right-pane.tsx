import { useState } from "react";
import { AppWindow, Code2, GitCompare, ShieldCheck } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { EmptyState } from "../../../components/ui/empty-state.js";
import { Tabs, type TabItem } from "../../../components/ui/tabs.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import type { VisualEditLocator } from "../types/workspace-model.js";
import { ChangesPane } from "./changes-pane.js";
import { LivePreviewPane } from "./live-preview-pane.js";
import { QualityPane } from "./quality-pane.js";
import { QueryFeedback } from "./query-feedback.js";
import { RestoreVersionButton } from "./restore-version-button.js";
import { ExportVersionButton, SourcePane } from "./source-pane.js";
import { selectQualityVersion, useWorkspaceVersions, type VersionRef } from "./version-queries.js";

export { useWorkspaceVersions } from "./version-queries.js";
export { ExportVersionButton } from "./source-pane.js";

export type RightTab = "preview" | "code" | "changes" | "quality";

export interface WorkspaceRightPaneProps {
    projectId: string;
    currentVersionId: string | null;
    currentVersionNumber: number | null;
    candidateId?: string | null;
    qualityTarget?: VersionRef | null;
    operationId?: string | null;
    operationActive?: boolean;
    operationPhase?: string | null;
    appAdminRequired?: boolean;
    viewedVersionId?: string | null;
    onViewVersion?: (versionId: string | null) => void;
    onSelectLocator?: (locator: VisualEditLocator) => void;
    previewStale?: boolean;
    onReloadCurrent?: () => void;
    activeTab?: RightTab;
    onTabChange?: (tab: RightTab) => void;
}

function HistoricalActions({
    props,
    version,
}: {
    props: WorkspaceRightPaneProps;
    version: VersionRef;
}) {
    const { t } = useI18n();
    if (version.kind !== "version" || !version.id || version.id === props.currentVersionId)
        return null;
    return (
        <div className="flex flex-wrap items-center gap-2 bg-[var(--bg-subtle)] p-2 text-sm">
            <p>{t.preview.historicalBanner}</p>
            <Button variant="secondary" onClick={() => props.onViewVersion?.(null)}>
                {t.preview.historicalBackLatest}
            </Button>
            <RestoreVersionButton
                key={`${version.id}:${props.currentVersionId}`}
                projectId={props.projectId}
                sourceVersionId={version.id}
                currentVersionId={props.currentVersionId}
                onAccepted={() => props.onViewVersion?.(null)}
            />
        </div>
    );
}

function useRightSelection(props: WorkspaceRightPaneProps) {
    const [internalTab, setInternalTab] = useState<RightTab>("preview");
    const [showCandidate, setShowCandidate] = useState(false);
    const active = props.activeTab ?? internalTab;
    const setActive = (tab: RightTab) => {
        setInternalTab(tab);
        props.onTabChange?.(tab);
    };
    const versionId = props.viewedVersionId || props.currentVersionId || "";
    const candidateId = showCandidate || !versionId ? props.candidateId : null;
    const version: VersionRef = candidateId
        ? { kind: "candidate", id: candidateId }
        : { kind: "version", id: versionId };
    return { active, setActive, version, setShowCandidate };
}

function ReferenceToolbar({
    props,
    selection,
    versionNumber,
}: {
    props: WorkspaceRightPaneProps;
    selection: ReturnType<typeof useRightSelection>;
    versionNumber?: number;
}) {
    const { t } = useI18n();
    const hasBadge = selection.version.kind === "candidate" || Boolean(versionNumber);
    const hasToggle = Boolean(props.candidateId && props.currentVersionId);
    const hasExport =
        selection.active === "code" &&
        selection.version.kind === "version" &&
        Boolean(selection.version.id);
    if (!hasBadge && !hasToggle && !hasExport) return null;
    return (
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-1.5 text-xs text-[var(--text-secondary)]">
            {selection.version.kind === "candidate" ? (
                <span>{t.versions.candidateBadge}</span>
            ) : versionNumber ? (
                <span>
                    V{versionNumber} · {t.versions.committedBadge}
                </span>
            ) : null}
            {props.candidateId && props.currentVersionId ? (
                <Button
                    size="xs"
                    variant="secondary"
                    onClick={() =>
                        selection.setShowCandidate(selection.version.kind !== "candidate")
                    }
                >
                    {selection.version.kind === "candidate"
                        ? t.versions.committedTreeLabel
                        : t.versions.candidateTreeLabel}
                </Button>
            ) : null}
            {selection.active === "code" &&
            selection.version.kind === "version" &&
            selection.version.id ? (
                <ExportVersionButton projectId={props.projectId} versionId={selection.version.id} />
            ) : null}
        </div>
    );
}

function emptyPaneMeta(active: RightTab, t: ReturnType<typeof useI18n>["t"]) {
    if (active === "code") {
        return {
            icon: <Code2 className="h-5 w-5" />,
            title: t.versions.codeEmptyTitle,
            description: t.versions.codeEmptyBody,
        };
    }
    if (active === "changes") {
        return {
            icon: <GitCompare className="h-5 w-5" />,
            title: t.versions.changesEmptyTitle,
            description: t.versions.changesEmptyBody,
        };
    }
    if (active === "quality") {
        return {
            icon: <ShieldCheck className="h-5 w-5" />,
            title: t.versions.qualityNoReport,
            description: t.versions.qualityEmptyBody,
        };
    }
    return {
        icon: <AppWindow className="h-5 w-5" />,
        title: t.preview.emptyTitle,
        description: t.preview.emptyBody,
    };
}

function SecondaryPane({
    props,
    active,
    version,
}: {
    props: WorkspaceRightPaneProps;
    active: RightTab;
    version: VersionRef;
}) {
    const { t } = useI18n();
    const { projectId } = props;
    const versions = useWorkspaceVersions(projectId);
    if (active === "preview") return null;
    if (!version.id) {
        const empty = emptyPaneMeta(active, t);
        return <EmptyState icon={empty.icon} title={empty.title} description={empty.description} />;
    }
    if (active === "code")
        return (
            <SourcePane
                key={`${version.kind}:${version.id}`}
                projectId={projectId}
                version={version}
            />
        );
    if (active === "quality") return <QualityPane projectId={projectId} version={version} />;
    if (!versions.data)
        return (
            <QueryFeedback
                error={versions.error}
                pending={versions.isPending}
                retry={() => void versions.refetch()}
            />
        );
    return (
        <ChangesPane
            projectId={projectId}
            versions={versions.data}
            currentVersionId={props.currentVersionId}
            initialTarget={version}
            candidateId={props.candidateId}
        />
    );
}

export function WorkspaceRightPane(props: WorkspaceRightPaneProps) {
    const { t } = useI18n();
    const versions = useWorkspaceVersions(props.projectId);
    const selection = useRightSelection(props);
    const { active, version, setActive } = selection;
    const items: TabItem<RightTab>[] = [
        { id: "preview", label: t.workspace.tabPreview },
        { id: "code", label: t.workspace.tabCode },
        { id: "changes", label: t.workspace.tabChanges },
        { id: "quality", label: t.workspace.tabQuality },
    ];
    const qualityVersion = selectQualityVersion({
        override: props.qualityTarget,
        viewedVersionId: props.viewedVersionId,
        fallback: version,
    });
    const versionNumber =
        versions.data?.find((item) => item.id === version.id)?.versionNumber ??
        (version.id === props.currentVersionId
            ? (props.currentVersionNumber ?? undefined)
            : undefined);
    return (
        <section className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--bg-canvas)]">
            <Tabs
                items={items}
                active={active}
                onSelect={setActive}
                ariaLabel={t.workspace.tabPreview}
                className="hidden overflow-x-auto border-b border-[var(--border-default)] bg-[var(--bg-surface)] lg:flex"
            />
            <ReferenceToolbar
                props={props}
                selection={
                    active === "quality" ? { ...selection, version: qualityVersion } : selection
                }
                versionNumber={versionNumber}
            />
            <HistoricalActions props={props} version={version} />
            <div hidden={active !== "preview"} className="min-h-0 flex-1">
                <LivePreviewPane {...props} version={version} active={active === "preview"} />
            </div>
            <SecondaryPane
                props={props}
                active={active}
                version={active === "quality" ? qualityVersion : version}
            />
        </section>
    );
}
