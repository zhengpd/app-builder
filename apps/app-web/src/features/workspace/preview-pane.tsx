import { useState } from "react";
import {
    AlertTriangle,
    Crosshair,
    History,
    Monitor,
    RefreshCw,
    Smartphone,
    Tablet,
} from "lucide-react";
import { useI18n } from "../../i18n/i18n-context.js";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import type { VisualEditLocator } from "./types/workspace-model.js";

type ViewportMode = "desktop" | "tablet" | "mobile";

const VIEWPORT_WIDTHS: Record<ViewportMode, string> = {
    desktop: "100%",
    tablet: "768px",
    mobile: "390px",
};

function buildPreviewSrcDoc(projectName: string, versionNumber: number): string {
    const safeName = projectName.replace(/</g, "&lt;");
    return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><style>
body{font-family:system-ui,sans-serif;margin:0;padding:24px;background:#f8fafc;color:#0f172a;}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:20px;max-width:680px;}
.tag{display:inline-block;font-size:12px;padding:2px 10px;border-radius:999px;background:#eff6ff;color:#2563eb;}
</style></head><body><div class="card"><span class="tag">V${versionNumber}</span><h2>${safeName}</h2><p>Interactive sandbox preview host ready.</p></div></body></html>`;
}

function ViewportSwitcher({
    viewport,
    onChange,
}: {
    viewport: ViewportMode;
    onChange: (next: ViewportMode) => void;
}) {
    const { t } = useI18n();
    const modes: Array<{ id: ViewportMode; label: string; Icon: typeof Monitor }> = [
        { id: "desktop", label: t.preview.viewportDesktop, Icon: Monitor },
        { id: "tablet", label: t.preview.viewportTablet, Icon: Tablet },
        { id: "mobile", label: t.preview.viewportMobile, Icon: Smartphone },
    ];

    return (
        <div className="flex items-center gap-1.5">
            {modes.map(({ id, label, Icon }) => (
                <Button
                    key={id}
                    variant={viewport === id ? "secondary" : "ghost"}
                    onClick={() => onChange(id)}
                    className="px-2.5 py-1 text-xs"
                >
                    <Icon className="h-3.5 w-3.5" />
                    <span>{label}</span>
                </Button>
            ))}
        </div>
    );
}

interface PreviewToolbarProps {
    viewport: ViewportMode;
    viewingVersionNumber: number;
    isHistorical: boolean;
    visualEditActive: boolean;
    onViewportChange: (next: ViewportMode) => void;
    onToggleVisualEdit: () => void;
    onRefresh: () => void;
}

function PreviewToolbar(props: PreviewToolbarProps) {
    const { t } = useI18n();
    const visualLabel = props.visualEditActive
        ? t.preview.visualEditActive
        : t.preview.visualEditToggle;

    return (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2">
            <ViewportSwitcher viewport={props.viewport} onChange={props.onViewportChange} />
            <div className="flex items-center gap-2">
                <Badge tone={props.isHistorical ? "warning" : "accent"} className="font-mono">
                    V{props.viewingVersionNumber}
                </Badge>
                <Button
                    variant={props.visualEditActive ? "primary" : "secondary"}
                    data-testid="visual-edit-toggle"
                    onClick={props.onToggleVisualEdit}
                    className="px-2.5 py-1 text-xs"
                >
                    <Crosshair className="h-3.5 w-3.5" />
                    <span>{visualLabel}</span>
                </Button>
                <Button
                    variant="ghost"
                    onClick={props.onRefresh}
                    aria-label={t.preview.refreshButton}
                    className="px-2 py-1 text-xs"
                >
                    <RefreshCw className="h-3.5 w-3.5" />
                </Button>
            </div>
        </div>
    );
}

function StaleBanner({ onReload }: { onReload: () => void }) {
    const { t } = useI18n();
    return (
        <div
            data-testid="preview-stale-banner"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-xs text-[var(--danger)]"
        >
            <span className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{t.preview.staleBanner}</span>
            </span>
            <Button variant="danger" onClick={onReload} className="px-2.5 py-1 text-xs">
                {t.preview.staleReloadButton}
            </Button>
        </div>
    );
}

function HistoricalBanner({ onBack, onRestore }: { onBack: () => void; onRestore: () => void }) {
    const { t } = useI18n();
    return (
        <div
            data-testid="historical-preview-banner"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-[var(--warning)]"
        >
            <span className="flex items-center gap-1.5 font-medium">
                <History className="h-4 w-4 shrink-0" />
                <span>{t.preview.historicalBanner}</span>
            </span>
            <div className="flex items-center gap-2">
                <Button variant="secondary" onClick={onBack} className="px-2.5 py-1 text-xs">
                    {t.preview.historicalBackLatest}
                </Button>
                <Button variant="primary" onClick={onRestore} className="px-2.5 py-1 text-xs">
                    {t.preview.historicalRestore}
                </Button>
            </div>
        </div>
    );
}

function VisualEditBar({
    locator,
    onPick,
}: {
    locator: VisualEditLocator | null;
    onPick: () => void;
}) {
    const { t } = useI18n();
    return (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-blue-200 bg-[var(--accent-subtle)] px-4 py-2 text-xs text-[var(--accent)]">
            <span>{t.preview.visualEditHint}</span>
            <div className="flex items-center gap-2">
                {locator ? (
                    <Badge tone="accent" className="font-mono">
                        {t.preview.locatorChipLabel}: {locator.sourceFile}:{locator.sourceLine}
                    </Badge>
                ) : null}
                <Button
                    variant="secondary"
                    data-testid="visual-edit-pick-btn"
                    onClick={onPick}
                    className="px-2.5 py-1 text-xs"
                >
                    <Crosshair className="h-3.5 w-3.5" />
                    <span>PipelineBoard.tsx:28</span>
                </Button>
            </div>
        </div>
    );
}

function PreviewIframeSurface(props: {
    viewport: ViewportMode;
    visualEditActive: boolean;
    reloadKey: number;
    projectName: string;
    viewingVersionNumber: number;
}) {
    const { t } = useI18n();
    const borderCls = props.visualEditActive
        ? "border-2 border-[var(--accent)]"
        : "border-[var(--border-default)]";

    return (
        <div className="flex flex-1 items-stretch justify-center overflow-auto p-4">
            <div
                style={{ width: VIEWPORT_WIDTHS[props.viewport] }}
                className={`h-full min-h-[420px] overflow-hidden rounded-xl border bg-[var(--bg-surface)] shadow-xs transition-all ${borderCls}`}
            >
                <iframe
                    key={props.reloadKey}
                    title={t.preview.iframeTitle}
                    sandbox="allow-scripts allow-forms"
                    srcDoc={buildPreviewSrcDoc(props.projectName, props.viewingVersionNumber)}
                    className="h-full w-full border-0"
                />
            </div>
        </div>
    );
}

export interface PreviewPaneProps {
    projectName: string;
    currentVersionNumber: number;
    viewingVersionNumber: number;
    currentVersionId: string;
    isStale: boolean;
    visualEditLocator: VisualEditLocator | null;
    onBackToLatest: () => void;
    onRestoreViewingVersion: () => void;
    onReloadStaleVersion: () => void;
    onSelectVisualEdit: (locator: VisualEditLocator) => void;
}

export function PreviewPane(props: PreviewPaneProps) {
    const [viewport, setViewport] = useState<ViewportMode>("desktop");
    const [visualEditActive, setVisualEditActive] = useState(false);
    const [reloadKey, setReloadKey] = useState(0);
    const isHistorical = props.viewingVersionNumber < props.currentVersionNumber;

    const handlePick = () =>
        props.onSelectVisualEdit({
            sourceFile: "src/components/PipelineBoard.tsx",
            sourceLine: 28,
            sourceColumn: 12,
            elementTag: "section",
            elementTextPreview: "Stage Filters: All | Lead | Active | Won",
            versionId: props.currentVersionId,
        });

    return (
        <div className="flex h-full flex-col bg-[var(--bg-canvas)]">
            <PreviewToolbar
                viewport={viewport}
                viewingVersionNumber={props.viewingVersionNumber}
                isHistorical={isHistorical}
                visualEditActive={visualEditActive}
                onViewportChange={setViewport}
                onToggleVisualEdit={() => setVisualEditActive((prev) => !prev)}
                onRefresh={() => setReloadKey((prev) => prev + 1)}
            />
            {props.isStale ? <StaleBanner onReload={props.onReloadStaleVersion} /> : null}
            {isHistorical ? (
                <HistoricalBanner
                    onBack={props.onBackToLatest}
                    onRestore={props.onRestoreViewingVersion}
                />
            ) : null}
            {visualEditActive ? (
                <VisualEditBar locator={props.visualEditLocator} onPick={handlePick} />
            ) : null}
            <PreviewIframeSurface
                viewport={viewport}
                visualEditActive={visualEditActive}
                reloadKey={reloadKey}
                projectName={props.projectName}
                viewingVersionNumber={props.viewingVersionNumber}
            />
        </div>
    );
}
