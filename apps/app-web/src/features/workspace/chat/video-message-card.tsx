import { useState } from "react";
import { AlertTriangle, Clapperboard, Loader2, RefreshCw, Sparkles, XCircle } from "lucide-react";
import {
    videoCardMetadataSchema,
    type MediaJobStatus,
    type VideoCardMetadata,
} from "@app-builder/contracts";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Card } from "../../../components/ui/card.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import type { DisplayMessage } from "./chat-data.js";
import type { MessageCardActions } from "./message-cards.js";

export function parseVideoCardMetadata(message: DisplayMessage): VideoCardMetadata | null {
    if (message.type !== "video_card") return null;
    const parsed = videoCardMetadataSchema.safeParse(message.metadata);
    return parsed.success ? parsed.data : null;
}

function isInFlightStatus(status: MediaJobStatus): boolean {
    return (
        status === "queued" ||
        status === "submitting" ||
        status === "generating" ||
        status === "downloading" ||
        status === "cancelling"
    );
}

function statusBadgeInfo(
    status: MediaJobStatus,
    ws: ReturnType<typeof useI18n>["t"]["workspace"],
): { label: string; tone: "accent" | "success" | "danger" | "neutral" } {
    switch (status) {
        case "queued":
            return { label: ws.videoCardStatusQueued, tone: "accent" };
        case "submitting":
        case "generating":
            return { label: ws.videoCardStatusGenerating, tone: "accent" };
        case "downloading":
            return { label: ws.videoCardStatusDownloading, tone: "accent" };
        case "cancelling":
            return { label: ws.videoCardStatusCancelling, tone: "neutral" };
        case "ready":
            return { label: ws.videoCardStatusReady, tone: "success" };
        case "failed":
            return { label: ws.videoCardStatusFailed, tone: "danger" };
        case "cancelled":
            return { label: ws.videoCardStatusCancelled, tone: "neutral" };
    }
}

function formatBytesMb(bytes: number | null | undefined): string {
    if (!bytes || bytes <= 0) return "";
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function VideoRevisionTabs({
    revisions,
    activeId,
    onSelect,
}: {
    revisions: readonly VideoCardMetadata[];
    activeId: string;
    onSelect: (id: string) => void;
}) {
    if (revisions.length <= 1) return null;
    return (
        <div className="flex flex-wrap gap-1">
            {revisions.map((item) => (
                <button
                    key={item.videoJobId}
                    type="button"
                    onClick={() => onSelect(item.videoJobId)}
                    className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                        item.videoJobId === activeId
                            ? "border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)]"
                            : "border-[var(--border-default)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                    }`}
                >
                    v{item.revision}
                </button>
            ))}
        </div>
    );
}

function VideoReviseForm({
    disabled,
    value,
    onChange,
    onSubmit,
    onCancel,
}: {
    disabled: boolean;
    value: string;
    onChange: (value: string) => void;
    onSubmit: (prompt: string) => void;
    onCancel: () => void;
}) {
    const { t } = useI18n();
    return (
        <div className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-2">
            <textarea
                rows={2}
                value={value}
                onChange={(event) => onChange(event.target.value)}
                placeholder={t.workspace.videoCardRevisePlaceholder}
                data-testid="video-revise-input"
                className="w-full resize-none rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            <div className="flex justify-end gap-1.5">
                <Button variant="ghost" size="xs" onClick={onCancel}>
                    {t.common.cancel}
                </Button>
                <Button
                    variant="secondary"
                    size="xs"
                    disabled={disabled || !value.trim()}
                    data-testid="video-revise-submit"
                    onClick={() => onSubmit(value.trim())}
                >
                    {t.workspace.videoCardReviseSubmit}
                </Button>
            </div>
        </div>
    );
}

function VideoCardHeader({ active }: { active: VideoCardMetadata }) {
    const { t } = useI18n();
    const badge = statusBadgeInfo(active.status, t.workspace);
    return (
        <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <Clapperboard className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span>{t.workspace.videoCardTitle}</span>
                <Badge tone="neutral">v{active.revision}</Badge>
                <Badge tone={badge.tone}>{badge.label}</Badge>
            </div>
            <span className="text-[11px] text-[var(--text-muted)]">
                {active.resolution} · {active.durationSec}s · {active.aspectRatio}
                {active.sizeBytes ? ` · ${formatBytesMb(active.sizeBytes)}` : ""}
            </span>
        </div>
    );
}

function VideoCardPreview({ active }: { active: VideoCardMetadata }) {
    const { t } = useI18n();
    if (active.status !== "ready" || !active.assetId) return null;
    const videoUrl = `/api/v1/assets/${encodeURIComponent(active.assetId)}/content`;
    const posterUrl = active.posterAssetId
        ? `/api/v1/assets/${encodeURIComponent(active.posterAssetId)}/content`
        : undefined;
    return (
        <>
            <div className="overflow-hidden rounded-lg border border-[var(--border-default)] bg-black">
                <video
                    key={active.videoJobId}
                    controls
                    playsInline
                    preload="metadata"
                    poster={posterUrl}
                    src={videoUrl}
                    data-testid="video-card-player"
                    className="max-h-72 w-full object-contain"
                />
            </div>
            {active.softSizeWarning ? (
                <div
                    role="status"
                    className="flex items-start gap-1.5 rounded-md border border-amber-300/70 bg-amber-50/70 px-2.5 py-1.5 text-[11px] text-amber-900"
                >
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{t.workspace.videoCardSoftSizeWarning}</span>
                </div>
            ) : null}
        </>
    );
}

function VideoCardBody({ active }: { active: VideoCardMetadata }) {
    const { t } = useI18n();
    const inFlight = isInFlightStatus(active.status);
    const localizedError =
        active.errorCode && active.errorCode in t.errors
            ? t.errors[active.errorCode as keyof typeof t.errors]
            : active.errorMessage;
    return (
        <>
            <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{active.prompt}</p>
            {inFlight ? (
                <div className="flex items-center gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2.5 text-xs text-[var(--text-secondary)]">
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--accent)]" />
                    <span>{t.workspace.videoCardNonBlockingHint}</span>
                </div>
            ) : null}
            <VideoCardPreview active={active} />
            {active.status === "failed" && localizedError ? (
                <p role="alert" className="text-xs text-[var(--danger)]">
                    {localizedError}
                </p>
            ) : null}
        </>
    );
}

interface VideoCardActionsBarProps {
    active: VideoCardMetadata;
    actions: MessageCardActions;
    onOpenRevise: () => void;
}

function VideoCardActionsBar({ active, actions, onOpenRevise }: VideoCardActionsBarProps) {
    const { t } = useI18n();
    const inFlight = isInFlightStatus(active.status);
    const showCancel = inFlight && active.status !== "cancelling";
    const showEmbed = active.status === "ready" && Boolean(active.assetId);
    const reviseLabel =
        active.status === "ready" ? t.workspace.videoCardRevise : t.workspace.videoCardRetry;
    return (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
            {showCancel ? (
                <Button
                    variant="secondary"
                    size="xs"
                    disabled={Boolean(actions.videoActionDisabled)}
                    data-testid="video-card-cancel"
                    onClick={() => void actions.onCancelVideoJob?.(active.videoJobId)}
                >
                    <XCircle className="h-3.5 w-3.5" />
                    <span>{t.workspace.videoCardCancel}</span>
                </Button>
            ) : null}
            {showEmbed ? (
                <Button
                    variant="primary"
                    size="xs"
                    disabled={Boolean(actions.embedVideoDisabled)}
                    data-testid="video-card-embed"
                    onClick={() => void actions.onEmbedVideo?.(active.assetId!)}
                >
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>{t.workspace.videoCardEmbed}</span>
                </Button>
            ) : null}
            {!inFlight ? (
                <Button
                    variant="secondary"
                    size="xs"
                    disabled={Boolean(actions.videoActionDisabled)}
                    data-testid="video-card-revise"
                    onClick={onOpenRevise}
                >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>{reviseLabel}</span>
                </Button>
            ) : null}
        </div>
    );
}

interface VideoMessageCardProps {
    message: DisplayMessage;
    actions: MessageCardActions;
    revisions?: readonly VideoCardMetadata[];
}

function toReviseParams(active: VideoCardMetadata) {
    return {
        durationSec: active.durationSec,
        resolution: active.resolution,
        aspectRatio: active.aspectRatio,
        generateAudio: active.generateAudio,
        firstFrameAssetId: active.posterAssetId ?? null,
    };
}

export function VideoMessageCard({ message, actions, revisions = [] }: VideoMessageCardProps) {
    const own = parseVideoCardMetadata(message);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [reviseOpen, setReviseOpen] = useState(false);
    const [reviseText, setReviseText] = useState("");
    if (!own) return null;
    const active =
        (selectedId ? revisions.find((item) => item.videoJobId === selectedId) : undefined) ?? own;

    const handleReviseSubmit = async (prompt: string) => {
        const ok = await actions.onReviseVideo?.(active.videoJobId, prompt, toReviseParams(active));
        if (ok !== false) {
            setReviseOpen(false);
            setReviseText("");
        }
    };

    return (
        <Card
            className="space-y-2.5 border-[var(--border-default)] bg-[var(--bg-surface)] p-3"
            data-testid="video-message-card"
            data-video-job-id={active.videoJobId}
            data-video-status={active.status}
        >
            <VideoCardHeader active={active} />
            <VideoRevisionTabs
                revisions={revisions}
                activeId={active.videoJobId}
                onSelect={setSelectedId}
            />
            <VideoCardBody active={active} />
            {reviseOpen ? (
                <VideoReviseForm
                    disabled={Boolean(actions.videoActionDisabled)}
                    value={reviseText}
                    onChange={setReviseText}
                    onSubmit={(prompt) => void handleReviseSubmit(prompt)}
                    onCancel={() => setReviseOpen(false)}
                />
            ) : null}
            <VideoCardActionsBar
                active={active}
                actions={actions}
                onOpenRevise={() => {
                    setReviseText(active.prompt);
                    setReviseOpen(true);
                }}
            />
        </Card>
    );
}
