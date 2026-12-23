import {
    useEffect,
    useRef,
    useState,
    type CSSProperties,
    type KeyboardEvent,
    type PointerEvent,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import {
    projectWorkspaceSnapshotSchema,
    type ProjectWorkspaceSnapshot,
} from "@app-builder/contracts";
import { Button } from "../../components/ui/button.js";
import { Tabs, type TabItem } from "../../components/ui/tabs.js";
import { useI18n } from "../../i18n/i18n-context.js";
import { apiRequest } from "../../lib/api-client.js";
import { errorCode } from "../../lib/error-messages.js";
import { queryKeys } from "../../lib/query-keys.js";
import { useOperation } from "./chat/chat-data.js";
import { isTerminal } from "./chat/chat-operation.js";
import { ChatWorkspacePanel } from "./chat/chat-workspace-panel.js";
import { codeTreeCandidateId, type VersionRef } from "./right-pane/version-queries.js";
import { WorkspaceRightPane, type RightTab } from "./right-pane/workspace-right-pane.js";
import { WorkspaceTopBar } from "./top-bar/workspace-top-bar.js";
import type { VisualEditLocator, WorkspaceState } from "./types/workspace-model.js";
import { WorkspaceFixtureView } from "./workspace-fixture-view.js";

const MIN_CHAT_WIDTH = 320;
const MAX_CHAT_WIDTH = 560;
const DEFAULT_CHAT_WIDTH = 400;

function clampWidth(value: number): number {
    return Math.min(MAX_CHAT_WIDTH, Math.max(MIN_CHAT_WIDTH, value));
}

function useProjectSnapshot(projectId: string) {
    return useQuery<ProjectWorkspaceSnapshot>({
        queryKey: queryKeys.projectSnapshot(projectId),
        enabled: Boolean(projectId),
        queryFn: async ({ signal }) =>
            (
                await apiRequest(`/api/v1/projects/${encodeURIComponent(projectId)}`, {
                    schema: projectWorkspaceSnapshotSchema,
                    signal,
                })
            ).data,
    });
}

function usePreviewStaleFlag(currentVersionId: string | null, viewedVersionId: string | null) {
    const previousVersion = useRef<string | null>(currentVersionId);
    const [stale, setStale] = useState(false);

    useEffect(() => {
        const prev = previousVersion.current;
        previousVersion.current = currentVersionId;
        if (prev && currentVersionId && prev !== currentVersionId && !viewedVersionId) {
            setStale(true);
        }
    }, [currentVersionId, viewedVersionId]);

    return { stale, clearStale: () => setStale(false) };
}

type MobileTab = "chat" | RightTab;

function MobileWorkspaceTabs({
    mobilePane,
    rightTab,
    onSelectChat,
    onSelectRightTab,
}: {
    mobilePane: "chat" | "preview";
    rightTab: RightTab;
    onSelectChat: () => void;
    onSelectRightTab: (tab: RightTab) => void;
}) {
    const { t } = useI18n();
    const active: MobileTab = mobilePane === "chat" ? "chat" : rightTab;
    const items: TabItem<MobileTab>[] = [
        { id: "chat", label: t.workspace.tabChat },
        { id: "preview", label: t.workspace.tabPreview },
        { id: "code", label: t.workspace.tabCode },
        { id: "changes", label: t.workspace.tabChanges },
        { id: "quality", label: t.workspace.tabQuality },
    ];
    return (
        <Tabs
            items={items}
            active={active}
            onSelect={(tab) => {
                if (tab === "chat") onSelectChat();
                else onSelectRightTab(tab);
            }}
            ariaLabel={t.workspace.conversationTitle}
            className="overflow-x-auto border-b border-[var(--border-default)] bg-[var(--bg-surface)] lg:hidden"
        />
    );
}

function SplitHandle({ width, onResize }: { width: number; onResize: (next: number) => void }) {
    const dragStart = useRef<{ x: number; width: number } | null>(null);
    const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
        dragStart.current = { x: event.clientX, width };
        event.currentTarget.setPointerCapture(event.pointerId);
    };
    const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
        if (!dragStart.current) return;
        onResize(clampWidth(dragStart.current.width + (event.clientX - dragStart.current.x)));
    };
    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === "ArrowLeft") onResize(clampWidth(width - 24));
        if (event.key === "ArrowRight") onResize(clampWidth(width + 24));
    };
    return (
        <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-valuenow={width}
            aria-valuemin={MIN_CHAT_WIDTH}
            aria-valuemax={MAX_CHAT_WIDTH}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={() => {
                dragStart.current = null;
            }}
            onKeyDown={onKeyDown}
            className="hidden w-1.5 shrink-0 cursor-col-resize bg-[var(--border-default)]/50 hover:bg-[var(--accent)] focus:bg-[var(--accent)] lg:block"
        />
    );
}

interface WorkspacePanelsProps {
    snapshot: ProjectWorkspaceSnapshot;
    viewedVersionId: string | null;
    setViewedVersionId: (id: string | null) => void;
    locator: VisualEditLocator | null;
    setLocator: (loc: VisualEditLocator | null) => void;
    rightTab: RightTab;
    setRightTab: (tab: RightTab) => void;
    chatWidth: number;
    setChatWidth: (w: number) => void;
    mobilePane: "chat" | "preview";
    setMobilePane: (pane: "chat" | "preview") => void;
}

function LiveWorkspaceRightColumn({
    snapshot,
    viewedVersionId,
    setViewedVersionId,
    setLocator,
    rightTab,
    setRightTab,
    mobilePane,
    setMobilePane,
    qualityTarget,
    setQualityTarget,
}: WorkspacePanelsProps & {
    qualityTarget: VersionRef | null;
    setQualityTarget: (target: VersionRef | null) => void;
}) {
    const operation = useOperation(snapshot.id, snapshot.activeOperationId ?? "");
    const { stale, clearStale } = usePreviewStaleFlag(snapshot.currentVersionId, viewedVersionId);
    const operationActive = Boolean(operation.data && !isTerminal(operation.data.status));

    return (
        <div
            className={`min-h-0 min-w-0 flex-1 flex-col lg:flex ${
                mobilePane === "preview" ? "flex" : "hidden"
            }`}
        >
            <WorkspaceRightPane
                projectId={snapshot.id}
                currentVersionId={snapshot.currentVersionId}
                currentVersionNumber={snapshot.currentVersionNumber}
                candidateId={codeTreeCandidateId(operation.data)}
                qualityTarget={qualityTarget}
                operationId={snapshot.activeOperationId}
                operationActive={operationActive}
                operationPhase={operation.data?.phase}
                appAdminRequired={snapshot.appAdmin.authEnabled && !snapshot.appAdmin.hasAdmin}
                viewedVersionId={viewedVersionId}
                onViewVersion={(next) => {
                    setQualityTarget(null);
                    setViewedVersionId(next);
                }}
                onSelectLocator={(next) => {
                    setLocator(next);
                    setMobilePane("chat");
                }}
                previewStale={stale}
                onReloadCurrent={clearStale}
                activeTab={rightTab}
                onTabChange={setRightTab}
            />
        </div>
    );
}

function LiveWorkspacePanels(props: WorkspacePanelsProps) {
    const { snapshot, viewedVersionId, setViewedVersionId, locator, setLocator } = props;
    const [qualityTarget, setQualityTarget] = useState<VersionRef | null>(null);
    useEffect(() => setQualityTarget(null), [snapshot.activeOperationId]);
    const chatStyle = { "--chat-width": `${props.chatWidth}px` } as CSSProperties;
    return (
        <div className="flex min-h-0 flex-1 overflow-hidden">
            <div
                style={chatStyle}
                className={`min-h-0 shrink-0 flex-col lg:flex lg:w-[var(--chat-width)] ${
                    props.mobilePane === "chat" ? "flex w-full" : "hidden"
                }`}
            >
                <ChatWorkspacePanel
                    projectId={snapshot.id}
                    activeOperationId={snapshot.activeOperationId}
                    currentVersionId={snapshot.currentVersionId}
                    viewingVersionId={viewedVersionId}
                    visualEditLocator={locator}
                    onClearLocator={() => setLocator(null)}
                    onBackToLatest={() => {
                        setQualityTarget(null);
                        setViewedVersionId(null);
                    }}
                    onOpenPreview={() => {
                        props.setRightTab("preview");
                        props.setMobilePane("preview");
                    }}
                    onOpenChanges={() => {
                        props.setRightTab("changes");
                        props.setMobilePane("preview");
                    }}
                    onOpenQuality={(target) => {
                        setQualityTarget(
                            target?.candidateId
                                ? { kind: "candidate", id: target.candidateId }
                                : null,
                        );
                        if (target?.candidateId) setViewedVersionId(null);
                        props.setRightTab("quality");
                        props.setMobilePane("preview");
                    }}
                    onOpenVersions={() => {
                        props.setRightTab("changes");
                        props.setMobilePane("preview");
                    }}
                />
            </div>
            <SplitHandle width={props.chatWidth} onResize={props.setChatWidth} />
            <LiveWorkspaceRightColumn
                {...props}
                qualityTarget={qualityTarget}
                setQualityTarget={setQualityTarget}
            />
        </div>
    );
}

function LiveWorkspaceBody({ snapshot }: { snapshot: ProjectWorkspaceSnapshot }) {
    const [viewedVersionId, setViewedVersionId] = useState<string | null>(null);
    const [locator, setLocator] = useState<VisualEditLocator | null>(null);
    const [rightTab, setRightTab] = useState<RightTab>("preview");
    const [chatWidth, setChatWidth] = useState(DEFAULT_CHAT_WIDTH);
    const [mobilePane, setMobilePane] = useState<"chat" | "preview">("chat");

    return (
        <div className="flex h-screen flex-col bg-[var(--bg-canvas)]">
            <WorkspaceTopBar
                context={{ snapshot, versionId: viewedVersionId }}
                onViewVersion={setViewedVersionId}
            />
            <MobileWorkspaceTabs
                mobilePane={mobilePane}
                rightTab={rightTab}
                onSelectChat={() => setMobilePane("chat")}
                onSelectRightTab={(tab) => {
                    setRightTab(tab);
                    setMobilePane("preview");
                }}
            />
            <LiveWorkspacePanels
                snapshot={snapshot}
                viewedVersionId={viewedVersionId}
                setViewedVersionId={setViewedVersionId}
                locator={locator}
                setLocator={setLocator}
                rightTab={rightTab}
                setRightTab={setRightTab}
                chatWidth={chatWidth}
                setChatWidth={setChatWidth}
                mobilePane={mobilePane}
                setMobilePane={setMobilePane}
            />
        </div>
    );
}

function LiveWorkspace({ projectId }: { projectId: string }) {
    const { t } = useI18n();
    const snapshot = useProjectSnapshot(projectId);
    if (snapshot.isPending) {
        return (
            <main className="flex h-screen items-center justify-center bg-[var(--bg-canvas)]">
                <p role="status" className="text-sm text-[var(--text-secondary)]">
                    {t.common.loading}
                </p>
            </main>
        );
    }
    if (snapshot.isError || !snapshot.data) {
        return (
            <main className="flex h-screen flex-col items-center justify-center gap-3 bg-[var(--bg-canvas)] p-6">
                <p role="alert" className="text-sm text-[var(--danger)]">
                    {t.errors[errorCode(snapshot.error) ?? "INTERNAL_ERROR"]}
                </p>
                <div className="flex items-center gap-2">
                    <Button variant="secondary" onClick={() => void snapshot.refetch()}>
                        {t.common.retry}
                    </Button>
                    <Link to="/" className="text-sm underline">
                        {t.common.backHome}
                    </Link>
                </div>
            </main>
        );
    }
    return <LiveWorkspaceBody snapshot={snapshot.data} />;
}

export function WorkspacePage({ initialState }: { initialState?: WorkspaceState } = {}) {
    const { projectId = "" } = useParams();
    if (initialState) {
        return (
            <WorkspaceFixtureView
                key={projectId}
                projectId={projectId}
                initialState={initialState}
            />
        );
    }
    return <LiveWorkspace key={projectId} projectId={projectId} />;
}
