import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, Globe, Share2, ShieldCheck, ShieldOff } from "lucide-react";
import {
    projectWorkspaceSnapshotSchema,
    type InstructionDeliveryMode,
    type SseEvent,
} from "@app-builder/contracts";
import { useI18n } from "../../i18n/i18n-context.js";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { apiRequest, subscribeProjectEvents } from "../../lib/api-client.js";
import { useDraft } from "../../stores/draft-store.js";
import { ConversationPanel } from "./conversation-panel.js";
import { PreviewPane } from "./preview-pane.js";
import { CodeTreeViewer, VersionsTimelinePane } from "./versions-and-code-pane.js";
import { ShareTabPane } from "./workspace-share-pane.js";
import {
    createEmptyWorkspaceState,
    type VisualEditLocator,
    type WorkspaceState,
    type WorkspaceTab,
    type WorkspaceVersionItem,
} from "./types/workspace-model.js";

function applySseEvent(prev: WorkspaceState, event: SseEvent): WorkspaceState {
    if (event.type === "operation.status_changed") {
        return {
            ...prev,
            operationStatus: event.status,
            operationPhase: event.phase ?? prev.operationPhase,
        };
    }
    if (event.type === "operation.phase_changed") {
        return { ...prev, operationPhase: event.phase };
    }
    if (event.type === "version.committed") {
        return { ...prev, currentVersionNumber: event.versionNumber, previewStale: true };
    }
    return prev;
}

function restoreVersionState(prev: WorkspaceState, version: WorkspaceVersionItem): WorkspaceState {
    const nextNum = prev.currentVersionNumber + 1;
    return {
        ...prev,
        currentVersionNumber: nextNum,
        viewingVersionNumber: nextNum,
        versions: [
            {
                id: `ver_${nextNum}`,
                versionNumber: nextNum,
                summary: `Restored from V${version.versionNumber}`,
                createdAt: new Date().toISOString(),
                isCurrent: true,
                filesChanged: version.filesChanged,
            },
            ...prev.versions.map((item) => ({ ...item, isCurrent: false })),
        ],
    };
}

function appendUserMessage(
    prev: WorkspaceState,
    content: string,
    deliveryMode: InstructionDeliveryMode,
): WorkspaceState {
    return {
        ...prev,
        operationStatus: prev.operationStatus === "paused" ? "running" : prev.operationStatus,
        messages: [
            ...prev.messages,
            {
                id: `msg_${Date.now()}`,
                role: "user",
                content,
                deliveryMode,
                createdAt: new Date().toISOString(),
            },
        ],
    };
}

function TopBarTitleGroup({ state }: { state: WorkspaceState }) {
    const { t } = useI18n();
    const adminLabel = state.appAdminReady ? t.workspace.adminReady : t.workspace.adminUnset;

    return (
        <div className="flex items-center gap-3 min-w-0">
            <Link
                to="/"
                aria-label={t.common.backHome}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
            >
                <ArrowLeft className="h-4 w-4" />
                <span className="hidden sm:inline">{t.common.backHome}</span>
            </Link>
            <h1
                data-testid="workspace-title"
                className="truncate text-sm font-semibold text-[var(--text-primary)]"
            >
                {state.projectName}
            </h1>
            <Badge tone="accent" className="font-mono">
                V{state.currentVersionNumber}
            </Badge>
            <Badge
                tone={state.appAdminReady ? "success" : "warning"}
                className="hidden md:inline-flex gap-1"
            >
                {state.appAdminReady ? (
                    <ShieldCheck className="h-3 w-3" />
                ) : (
                    <ShieldOff className="h-3 w-3" />
                )}
                <span>{adminLabel}</span>
            </Badge>
        </div>
    );
}

function WorkspaceTopBar({
    state,
    onOpenShareTab,
}: {
    state: WorkspaceState;
    onOpenShareTab: () => void;
}) {
    const { t, toggleLocale } = useI18n();

    return (
        <header className="flex h-[52px] shrink-0 items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4">
            <TopBarTitleGroup state={state} />
            <div className="flex items-center gap-2">
                <Button
                    variant="secondary"
                    onClick={onOpenShareTab}
                    className="px-3 py-1.5 text-xs"
                >
                    <Share2 className="h-3.5 w-3.5" />
                    <span>{t.workspace.shareButton}</span>
                </Button>
                <Button
                    variant="secondary"
                    data-testid="locale-toggle"
                    onClick={toggleLocale}
                    className="px-3 py-1.5 text-xs"
                >
                    <Globe className="h-3.5 w-3.5" />
                    <span>{t.common.switchLanguage}</span>
                </Button>
            </div>
        </header>
    );
}

function RightWorkspaceTabs({
    activeTab,
    onSelectTab,
}: {
    activeTab: WorkspaceTab;
    onSelectTab: (tab: WorkspaceTab) => void;
}) {
    const { t } = useI18n();
    const tabs: Array<{ id: WorkspaceTab; label: string }> = [
        { id: "preview", label: t.workspace.tabPreview },
        { id: "code", label: t.workspace.tabCode },
        { id: "versions", label: t.workspace.tabVersions },
        { id: "share", label: t.workspace.tabShare },
    ];

    return (
        <div className="flex items-center gap-1 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 pt-2">
            {tabs.map((tab) => (
                <button
                    key={tab.id}
                    type="button"
                    data-testid={`tab-${tab.id}`}
                    onClick={() => onSelectTab(tab.id)}
                    className={`border-b-2 px-3 py-2 text-xs font-medium cursor-pointer ${
                        activeTab === tab.id
                            ? "border-[var(--accent)] text-[var(--accent)]"
                            : "border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                >
                    {tab.label}
                </button>
            ))}
        </div>
    );
}

interface RightWorkspacePanelProps {
    state: WorkspaceState;
    activeTab: WorkspaceTab;
    locator: VisualEditLocator | null;
    exportNotice: string | null;
    onSelectTab: (tab: WorkspaceTab) => void;
    onSetState: React.Dispatch<React.SetStateAction<WorkspaceState>>;
    onSelectLocator: (loc: VisualEditLocator) => void;
    onRestoreVersion: (ver: WorkspaceVersionItem) => void;
    onExport: () => void;
}

function SecondaryTabContent(props: RightWorkspacePanelProps) {
    const { state, activeTab, onSetState } = props;
    if (activeTab === "code") {
        return (
            <CodeTreeViewer
                candidateFiles={state.candidateFiles}
                committedFiles={state.committedFiles}
                exportNotice={props.exportNotice}
                onExport={props.onExport}
            />
        );
    }
    if (activeTab === "versions") {
        return (
            <VersionsTimelinePane
                versions={state.versions}
                onPreviewVersion={(verNum) => {
                    onSetState((p) => ({ ...p, viewingVersionNumber: verNum }));
                    props.onSelectTab("preview");
                }}
                onRestoreVersion={props.onRestoreVersion}
                onExport={props.onExport}
            />
        );
    }
    if (activeTab === "share") {
        return (
            <ShareTabPane
                state={state}
                onChangeExpiry={(shareExpiry) => onSetState((p) => ({ ...p, shareExpiry }))}
                onToggleShare={() => onSetState((p) => ({ ...p, shareActive: true }))}
                onToggleRemix={() => onSetState((p) => ({ ...p, remixEnabled: !p.remixEnabled }))}
            />
        );
    }
    return null;
}

function RightWorkspacePanel(props: RightWorkspacePanelProps) {
    const { state, activeTab, onSetState } = props;
    const handleRestoreViewing = () => {
        const target = state.versions.find((v) => v.versionNumber === state.viewingVersionNumber);
        if (target) {
            props.onRestoreVersion(target);
        }
    };

    return (
        <section className="flex h-full flex-col overflow-hidden">
            <RightWorkspaceTabs activeTab={activeTab} onSelectTab={props.onSelectTab} />
            <div className="relative flex-1 overflow-hidden">
                <div className={activeTab === "preview" ? "h-full" : "hidden"}>
                    <PreviewPane
                        projectName={state.projectName}
                        currentVersionNumber={state.currentVersionNumber}
                        viewingVersionNumber={state.viewingVersionNumber}
                        currentVersionId={state.currentVersionId ?? ""}
                        isStale={state.previewStale}
                        visualEditLocator={props.locator}
                        onBackToLatest={() =>
                            onSetState((p) => ({
                                ...p,
                                viewingVersionNumber: p.currentVersionNumber,
                            }))
                        }
                        onRestoreViewingVersion={handleRestoreViewing}
                        onReloadStaleVersion={() =>
                            onSetState((p) => ({
                                ...p,
                                previewStale: false,
                                viewingVersionNumber: p.currentVersionNumber,
                            }))
                        }
                        onSelectVisualEdit={props.onSelectLocator}
                    />
                </div>
                <SecondaryTabContent {...props} />
            </div>
        </section>
    );
}

function useProjectEventStream(
    projectId: string,
    enabled: boolean,
    setState: React.Dispatch<React.SetStateAction<WorkspaceState>>,
) {
    useEffect(() => {
        if (!enabled) {
            return;
        }
        return subscribeProjectEvents({
            projectId,
            onEvent: (ev) => setState((p) => applySseEvent(p, ev)),
        });
    }, [projectId, enabled, setState]);
}

function useWorkspaceSnapshot(
    projectId: string,
    enabled: boolean,
    setState: React.Dispatch<React.SetStateAction<WorkspaceState>>,
) {
    useEffect(() => {
        if (!enabled) {
            return;
        }
        let cancelled = false;
        void apiRequest(`/api/v1/projects/${projectId}`, {
            schema: projectWorkspaceSnapshotSchema,
        })
            .then(({ data }) => {
                if (cancelled) {
                    return;
                }
                setState((p) => ({
                    ...p,
                    projectName: data.name,
                    currentVersionId: data.currentVersionId,
                    currentVersionNumber: data.currentVersionNumber ?? 0,
                    viewingVersionNumber: data.currentVersionNumber ?? p.viewingVersionNumber,
                    appAdminReady: data.appAdmin.hasAdmin,
                    operationId: data.activeOperationId ?? p.operationId,
                    shareActive: data.shareActive,
                }));
            })
            .catch(() => {
                // U2/U4 surface load errors; keep the shell usable meanwhile.
            });
        return () => {
            cancelled = true;
        };
    }, [projectId, enabled, setState]);
}

function useWorkspaceController(projectId: string, initialState?: WorkspaceState) {
    const [state, setState] = useState<WorkspaceState>(
        () => initialState ?? createEmptyWorkspaceState(projectId),
    );
    const [activeTab, setActiveTab] = useState<WorkspaceTab>("preview");
    const [locator, setLocator] = useState<VisualEditLocator | null>(null);
    const [exportNotice, setExportNotice] = useState<string | null>(null);
    const { draft, update } = useDraft(projectId);
    const live = initialState === undefined;

    useProjectEventStream(projectId, live, setState);
    useWorkspaceSnapshot(projectId, live, setState);

    const updateDraft = (next: string) => update({ text: next });
    const setDeliveryMode = (mode: InstructionDeliveryMode) => update({ deliveryMode: mode });
    const handleSend = () => {
        if (!draft.text.trim()) {
            return;
        }
        setState((p) => appendUserMessage(p, draft.text.trim(), draft.deliveryMode));
        update({ text: "" });
        setLocator(null);
    };
    const updateHitl = (status: "answered" | "rejected" | "pending") =>
        setState((p) => ({
            ...p,
            interaction: p.interaction ? { ...p.interaction, status } : null,
        }));

    return {
        state,
        setState,
        activeTab,
        setActiveTab,
        draft: draft.text,
        deliveryMode: draft.deliveryMode,
        setDeliveryMode,
        locator,
        setLocator,
        exportNotice,
        setExportNotice,
        updateDraft,
        handleSend,
        updateHitl,
    };
}

export function WorkspacePage({ initialState }: { initialState?: WorkspaceState } = {}) {
    const { projectId = "" } = useParams();
    const { t } = useI18n();
    const ctrl = useWorkspaceController(projectId, initialState);

    return (
        <div className="flex h-screen flex-col bg-[var(--bg-canvas)]">
            <WorkspaceTopBar state={ctrl.state} onOpenShareTab={() => ctrl.setActiveTab("share")} />
            <div className="grid flex-1 grid-cols-1 lg:grid-cols-[380px_1fr] overflow-hidden">
                <ConversationPanel
                    status={ctrl.state.operationStatus}
                    phase={ctrl.state.operationPhase}
                    detailPurged={ctrl.state.detailPurged}
                    steps={ctrl.state.steps}
                    interaction={ctrl.state.interaction}
                    messages={ctrl.state.messages}
                    draft={ctrl.draft}
                    deliveryMode={ctrl.deliveryMode}
                    visualEditLocator={ctrl.locator}
                    onDraftChange={ctrl.updateDraft}
                    onDeliveryModeChange={ctrl.setDeliveryMode}
                    onClearLocator={() => ctrl.setLocator(null)}
                    onSendInstruction={ctrl.handleSend}
                    onInterrupt={() => ctrl.setState((p) => ({ ...p, operationStatus: "paused" }))}
                    onStop={() => ctrl.setState((p) => ({ ...p, operationStatus: "cancelled" }))}
                    onResume={() => ctrl.setState((p) => ({ ...p, operationStatus: "running" }))}
                    onApproveHitl={() => ctrl.updateHitl("answered")}
                    onRejectHitl={() => ctrl.updateHitl("rejected")}
                    onRevalidateHitl={() => ctrl.updateHitl("pending")}
                />
                <RightWorkspacePanel
                    state={ctrl.state}
                    activeTab={ctrl.activeTab}
                    locator={ctrl.locator}
                    exportNotice={ctrl.exportNotice}
                    onSelectTab={ctrl.setActiveTab}
                    onSetState={ctrl.setState}
                    onSelectLocator={ctrl.setLocator}
                    onRestoreVersion={(ver) => {
                        ctrl.setState((p) => restoreVersionState(p, ver));
                        ctrl.setActiveTab("preview");
                    }}
                    onExport={() => ctrl.setExportNotice(t.versions.exportSuccess)}
                />
            </div>
        </div>
    );
}
