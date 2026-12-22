import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
    AlertCircle,
    AppWindow,
    ExternalLink,
    Loader2,
    Monitor,
    RefreshCw,
    Smartphone,
    Tablet,
} from "lucide-react";
import { projectRequirementsResponseSchema } from "@app-builder/contracts";
import { Button } from "../../../components/ui/button.js";
import { EmptyState } from "../../../components/ui/empty-state.js";
import { SegmentedControl } from "../../../components/ui/tabs.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { apiRequest } from "../../../lib/api-client.js";
import { queryKeys } from "../../../lib/query-keys.js";
import type { VisualEditLocator } from "../types/workspace-model.js";
import { ExportVersionButton } from "./source-pane.js";
import { previewExchangeTarget, usePreviewSession } from "./preview-session.js";
import { QueryFeedback } from "./query-feedback.js";
import { VisualEditPreview } from "./visual-edit-preview.js";
import { workspaceProjectPath, type VersionRef } from "./version-queries.js";

export interface LivePreviewProps {
    projectId: string;
    version: VersionRef;
    currentVersionId: string | null;
    operationId?: string | null;
    operationActive?: boolean;
    operationPhase?: string | null;
    appAdminRequired?: boolean;
    active: boolean;
    previewStale?: boolean;
    onReloadCurrent?: () => void;
    onSelectLocator?: (locator: VisualEditLocator) => void;
}

function EmptyOrGenerating(props: LivePreviewProps) {
    const { t } = useI18n();
    const requirements = useQuery({
        queryKey: queryKeys.requirements(props.projectId),
        queryFn: async ({ signal }) =>
            (
                await apiRequest(`${workspaceProjectPath(props.projectId)}/requirements`, {
                    schema: projectRequirementsResponseSchema,
                    signal,
                })
            ).data,
        enabled: Boolean(props.operationActive),
    });
    if (!props.operationActive)
        return (
            <EmptyState
                icon={<AppWindow className="h-5 w-5" />}
                title={t.preview.emptyTitle}
                description={t.preview.emptyBody}
            />
        );
    return (
        <div className="space-y-2 p-4 text-sm">
            <h2 className="font-semibold">{t.preview.stateGeneratingTitle}</h2>
            {props.operationPhase ? (
                <p>
                    {t.preview.generatingPhaseLabel} · {props.operationPhase}
                </p>
            ) : null}
            {requirements.data?.acceptanceCriteria.length ? (
                <div>
                    <h3>{t.preview.generatingCriteriaLabel}</h3>
                    <ul className="list-disc ps-5">
                        {requirements.data.acceptanceCriteria.map((criterion) => (
                            <li key={criterion.id}>{criterion.description}</li>
                        ))}
                    </ul>
                </div>
            ) : (
                <QueryFeedback
                    error={requirements.error}
                    pending={requirements.isPending}
                    retry={() => void requirements.refetch()}
                />
            )}
        </div>
    );
}

const sizes = { desktop: "max-w-full", tablet: "max-w-[768px]", mobile: "max-w-[390px]" } as const;
type ViewportSize = keyof typeof sizes;

function ViewportSegmented({
    size,
    changeSize,
}: {
    size: ViewportSize;
    changeSize: (size: ViewportSize) => void;
}) {
    const { t } = useI18n();
    const items = [
        { value: "desktop" as const, Icon: Monitor, text: t.preview.viewportDesktop },
        { value: "tablet" as const, Icon: Tablet, text: t.preview.viewportTablet },
        { value: "mobile" as const, Icon: Smartphone, text: t.preview.viewportMobile },
    ];
    return (
        <SegmentedControl
            ariaLabel={t.preview.viewportDesktop}
            value={size}
            onChange={changeSize}
            options={items.map(({ value, Icon, text }) => ({
                value,
                title: text,
                label: (
                    <>
                        <Icon className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">{text}</span>
                    </>
                ),
            }))}
        />
    );
}

function PreviewToolbar({
    size,
    changeSize,
    href,
    refresh,
}: {
    size: ViewportSize;
    changeSize: (size: ViewportSize) => void;
    href?: string;
    refresh: () => void;
}) {
    const { t } = useI18n();
    return (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5">
            <ViewportSegmented size={size} changeSize={changeSize} />
            <div className="flex items-center gap-1.5">
                <Button
                    variant="ghost"
                    size="xs"
                    onClick={refresh}
                    aria-label={t.preview.refreshButton}
                    title={t.preview.refreshButton}
                >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">{t.preview.refreshButton}</span>
                </Button>
                {href ? (
                    <a
                        className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                    >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>{t.preview.openExternal}</span>
                    </a>
                ) : null}
            </div>
        </div>
    );
}

function LivePreviewStatus(props: {
    status: ReturnType<typeof usePreviewSession>["status"];
    refresh: () => void;
    projectId: string;
    version: VersionRef;
}) {
    const { status, refresh, projectId, version } = props;
    const { t } = useI18n();
    if (status === "sleeping" || status === "starting" || status === "expired") {
        const label =
            status === "sleeping"
                ? t.preview.stateSleepingTitle
                : status === "starting"
                  ? t.preview.stateStartingTitle
                  : t.preview.stateExpiredTitle;
        const tone =
            status === "expired"
                ? "border-amber-200/80 bg-amber-50/60 text-amber-900"
                : "border-[var(--border-default)] bg-[var(--bg-subtle)]/60 text-[var(--text-secondary)]";
        return (
            <div
                role="status"
                className={`flex items-center gap-2 border-b px-4 py-2 text-xs ${tone}`}
            >
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
                <span>{label}</span>
            </div>
        );
    }
    if (status !== "failed" && status !== "revoked") return null;
    return (
        <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-red-200/80 bg-red-50/50 px-4 py-2 text-xs"
        >
            <span className="flex items-center gap-1.5 text-[var(--danger)]">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>{t.preview.stateFailedTitle}</span>
            </span>
            <div className="flex items-center gap-1.5">
                <Button size="xs" variant="secondary" onClick={refresh}>
                    {t.preview.failedRetryButton}
                </Button>
                {version.kind === "version" ? (
                    <ExportVersionButton projectId={projectId} versionId={version.id} />
                ) : null}
            </div>
        </div>
    );
}

function useExpiredPreviewRefresh(preview: ReturnType<typeof usePreviewSession>) {
    const [renewedSession, setRenewedSession] = useState<string | null>(null);
    const id = preview.session.data?.previewId;
    const refresh = preview.refresh;
    const expired = preview.status === "expired";
    useEffect(() => {
        if (expired && id && renewedSession === null) {
            setRenewedSession(id);
            refresh();
        }
    }, [expired, id, refresh, renewedSession]);
}

function PreviewBanners({
    props,
    preview,
    ready,
}: {
    props: LivePreviewProps;
    preview: ReturnType<typeof usePreviewSession>;
    ready: boolean;
}) {
    const { t } = useI18n();
    return (
        <>
            <LivePreviewStatus
                status={preview.status}
                refresh={preview.refresh}
                projectId={props.projectId}
                version={props.version}
            />
            {ready && props.appAdminRequired ? (
                <p role="status" className="p-2 text-sm">
                    {t.preview.stateReadyAdminHint}
                </p>
            ) : null}
            {ready && props.operationActive ? (
                <p role="status" className="p-2 text-sm">
                    {t.preview.stateUpdatingTitle}
                </p>
            ) : null}
            {preview.detail.isError ? (
                <QueryFeedback
                    error={preview.detail.error}
                    pending={false}
                    retry={() => void preview.detail.refetch()}
                />
            ) : null}
        </>
    );
}

function StaleBanner({ onReload }: { onReload: () => void }) {
    const { t } = useI18n();
    return (
        <div role="alert" className="space-y-2 p-3">
            <p>{t.preview.staleBanner}</p>
            <Button onClick={onReload}>{t.preview.staleReloadButton}</Button>
        </div>
    );
}

function canRenderFrame(status: string | undefined, url: string | null): url is string {
    return Boolean(url && (status === "ready" || status === "sleeping" || status === "starting"));
}

function ServingPreview(props: LivePreviewProps) {
    const [size, setSize] = useState<ViewportSize>("desktop");
    const preview = usePreviewSession(props.projectId, props.version, props.currentVersionId);
    useExpiredPreviewRefresh(preview);
    const session = preview.session.data;
    const url = session
        ? previewExchangeTarget(session.originUrl, session.exchangeUrl, window.location.origin)
        : null;
    const ready = preview.status === "ready";
    if (props.previewStale || errorIsStale(preview)) {
        return <StaleBanner onReload={props.onReloadCurrent ?? preview.refresh} />;
    }
    if (!session || (ready && !url)) {
        return (
            <QueryFeedback
                error={preview.session.error ?? (session ? true : null)}
                pending={preview.session.isPending}
                retry={preview.refresh}
            />
        );
    }
    const locatorHandler =
        ready && props.version.kind === "version" ? props.onSelectLocator : undefined;
    return (
        <div className="flex h-full min-h-0 flex-col">
            <PreviewToolbar
                size={size}
                changeSize={setSize}
                href={ready && url ? session.originUrl : undefined}
                refresh={preview.refresh}
            />
            <PreviewBanners props={props} preview={preview} ready={ready} />
            {canRenderFrame(preview.status, url) ? (
                <VisualEditPreview
                    key={session.previewId}
                    projectId={props.projectId}
                    previewId={session.previewId}
                    origin={new URL(session.originUrl).origin}
                    url={url}
                    versionId={props.version.id}
                    heightClass={sizes[size]}
                    active={props.active && ready}
                    operationId={ready ? props.operationId : null}
                    onSelectLocator={locatorHandler}
                />
            ) : null}
        </div>
    );
}

function errorIsStale(preview: ReturnType<typeof usePreviewSession>) {
    const error = preview.session.error ?? preview.detail.error;
    return Boolean(error && "code" in error && error.code === "PREVIEW_VERSION_STALE");
}

export function LivePreviewPane(props: LivePreviewProps) {
    if (!props.version.id) return <EmptyOrGenerating {...props} />;
    return (
        <ServingPreview
            key={`${props.version.kind}:${props.version.id}:${props.currentVersionId}`}
            {...props}
        />
    );
}
