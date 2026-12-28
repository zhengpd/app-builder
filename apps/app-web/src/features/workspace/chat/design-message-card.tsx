import { useEffect, useState } from "react";
import { ImageOff, Maximize2, RefreshCw, Sparkles, X } from "lucide-react";
import { designCardMetadataSchema, type DesignCardMetadata } from "@app-builder/contracts";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Card } from "../../../components/ui/card.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import type { DisplayMessage } from "./chat-data.js";
import type { MessageCardActions } from "./message-cards.js";

export function parseDesignCardMetadata(message: DisplayMessage): DesignCardMetadata | null {
    if (message.type !== "design_card") return null;
    const parsed = designCardMetadataSchema.safeParse(message.metadata);
    return parsed.success ? parsed.data : null;
}

function isHexColor(value: string): boolean {
    return /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value.trim());
}

function DesignTokensBar({ tokens }: { tokens: Record<string, string> }) {
    const entries = Object.entries(tokens).slice(0, 6);
    if (entries.length === 0) return null;
    return (
        <div className="flex flex-wrap gap-1.5">
            {entries.map(([key, value]) => (
                <span
                    key={key}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)]"
                >
                    {isHexColor(value) ? (
                        <span
                            className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/15"
                            style={{ backgroundColor: value }}
                            aria-hidden="true"
                        />
                    ) : null}
                    <span className="font-medium">{key}:</span>
                    <span className="max-w-28 truncate">{value}</span>
                </span>
            ))}
        </div>
    );
}

function DesignLightbox({
    imageUrl,
    alt,
    onClose,
}: {
    imageUrl: string;
    alt: string;
    onClose: () => void;
}) {
    const { t } = useI18n();
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") onClose();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [onClose]);

    return (
        <div
            role="dialog"
            aria-modal="true"
            aria-label={t.workspace.designCardTitle}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
            onClick={onClose}
        >
            <div
                className="relative max-h-[90vh] max-w-[90vw] overflow-hidden rounded-xl bg-[var(--bg-surface)] p-2 shadow-xl"
                onClick={(event) => event.stopPropagation()}
            >
                <Button
                    variant="secondary"
                    size="xs"
                    className="absolute right-3 top-3 z-10"
                    onClick={onClose}
                    aria-label={t.workspace.designCardCloseLightbox}
                >
                    <X className="h-3.5 w-3.5" />
                </Button>
                <img
                    src={imageUrl}
                    alt={alt}
                    className="max-h-[84vh] max-w-[86vw] rounded-lg object-contain"
                />
            </div>
        </div>
    );
}

function RedesignFeedbackForm({
    disabled,
    value,
    onChange,
    onSubmit,
    onCancel,
}: {
    disabled: boolean;
    value: string;
    onChange: (value: string) => void;
    onSubmit: (feedback: string) => void;
    onCancel: () => void;
}) {
    const { t } = useI18n();
    return (
        <div className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-2">
            <textarea
                rows={2}
                value={value}
                onChange={(event) => onChange(event.target.value)}
                placeholder={t.workspace.designCardRedesignPlaceholder}
                className="w-full resize-none rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                data-testid="design-redesign-input"
            />
            <div className="flex justify-end gap-1.5">
                <Button variant="ghost" size="xs" onClick={onCancel}>
                    {t.workspace.designCardCancelRedesign}
                </Button>
                <Button
                    variant="secondary"
                    size="xs"
                    disabled={disabled}
                    data-testid="design-redesign-submit"
                    onClick={() =>
                        onSubmit(value.trim() || t.workspace.designCardDefaultRedesignPrompt)
                    }
                >
                    {t.workspace.designCardRedesignSubmit}
                </Button>
            </div>
        </div>
    );
}

interface DesignMessageCardProps {
    message: DisplayMessage;
    actions: MessageCardActions;
    superseded?: boolean;
    revisions?: readonly DesignCardMetadata[];
}

export function DesignMessageCard({
    message,
    actions,
    superseded = false,
    revisions = [],
}: DesignMessageCardProps) {
    const { t } = useI18n();
    const own = parseDesignCardMetadata(message);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const [lightboxOpen, setLightboxOpen] = useState(false);
    const [redesignOpen, setRedesignOpen] = useState(false);
    const [feedback, setFeedback] = useState("");
    const [imageError, setImageError] = useState(false);

    if (!own) {
        return (
            <Card className="p-3 text-xs text-[var(--text-secondary)]">
                {message.content || t.workspace.designCardTitle}
            </Card>
        );
    }

    const showSwitcher = !superseded && revisions.length > 1;
    const active =
        (showSwitcher && selectedId
            ? revisions.find((item) => item.designArtifactId === selectedId)
            : undefined) ?? own;
    const imageUrl = `/api/v1/assets/${encodeURIComponent(active.assetId)}/content`;

    const handleRedesignSubmit = async (text: string) => {
        const res = await actions.onRedesign?.(active.designArtifactId, text);
        if (res !== false) {
            setRedesignOpen(false);
            setFeedback("");
        }
    };

    return (
        <Card
            className={`space-y-2.5 p-3 ${
                superseded
                    ? "border-[var(--border-default)] bg-[var(--bg-subtle)]/40"
                    : "border-[var(--accent)]/40"
            }`}
            data-testid="design-message-card"
            data-superseded={superseded ? "true" : undefined}
            data-artifact-id={active.designArtifactId}
        >
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-xs font-semibold">
                    <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                    {t.workspace.designCardTitle}
                </span>
                <div className="flex items-center gap-1.5">
                    {superseded ? (
                        <Badge tone="neutral">{t.workspace.planCardSuperseded}</Badge>
                    ) : null}
                    <Badge tone={superseded ? "neutral" : "accent"}>
                        {t.workspace.planCardRevision} #{active.revision}
                    </Badge>
                </div>
            </div>

            {showSwitcher ? (
                <div
                    className="flex flex-wrap gap-1"
                    role="tablist"
                    aria-label={t.workspace.designCardRevisionTag}
                >
                    {revisions.map((item) => {
                        const isSelected = item.designArtifactId === active.designArtifactId;
                        return (
                            <Button
                                key={item.designArtifactId}
                                variant={isSelected ? "secondary" : "ghost"}
                                size="xs"
                                role="tab"
                                aria-selected={isSelected}
                                onClick={() => {
                                    setSelectedId(item.designArtifactId);
                                    setImageError(false);
                                }}
                            >
                                V{item.revision}
                            </Button>
                        );
                    })}
                </div>
            ) : null}

            <div className="group relative overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)]">
                {imageError ? (
                    <div className="flex h-36 flex-col items-center justify-center gap-2 p-4 text-xs text-[var(--text-muted)]">
                        <ImageOff className="h-5 w-5" />
                        <Button variant="ghost" size="xs" onClick={() => setImageError(false)}>
                            {t.common.retry}
                        </Button>
                    </div>
                ) : (
                    <>
                        <img
                            src={imageUrl}
                            alt={active.summary}
                            className="max-h-72 w-full cursor-zoom-in object-cover"
                            loading="lazy"
                            onError={() => setImageError(true)}
                            onClick={() => setLightboxOpen(true)}
                        />
                        <Button
                            variant="secondary"
                            size="xs"
                            className="absolute right-2 top-2 opacity-90"
                            onClick={() => setLightboxOpen(true)}
                            aria-label={t.workspace.designCardZoomImage}
                        >
                            <Maximize2 className="h-3 w-3" />
                        </Button>
                    </>
                )}
            </div>

            <p className="text-xs leading-relaxed text-[var(--text-primary)]">{active.summary}</p>
            <DesignTokensBar tokens={active.designTokensPreview} />

            {redesignOpen ? (
                <RedesignFeedbackForm
                    disabled={Boolean(actions.redesignDisabled)}
                    value={feedback}
                    onChange={setFeedback}
                    onCancel={() => setRedesignOpen(false)}
                    onSubmit={(text) => void handleRedesignSubmit(text)}
                />
            ) : null}

            <div className="flex flex-wrap gap-1.5 pt-0.5">
                {actions.onImplementDesign ? (
                    <Button
                        variant={superseded ? "secondary" : "primary"}
                        size="xs"
                        disabled={Boolean(actions.implementDesignDisabled)}
                        data-testid="design-implement-btn"
                        onClick={() => actions.onImplementDesign?.(active.designArtifactId)}
                    >
                        {t.workspace.designCardImplement}
                    </Button>
                ) : null}
                {actions.onRedesign ? (
                    <Button
                        variant={superseded ? "ghost" : "secondary"}
                        size="xs"
                        disabled={Boolean(actions.redesignDisabled)}
                        data-testid="design-redesign-btn"
                        onClick={() => setRedesignOpen((open) => !open)}
                    >
                        <RefreshCw className="mr-1 h-3 w-3" />
                        {t.workspace.designCardRedesign}
                    </Button>
                ) : null}
            </div>

            {lightboxOpen && !imageError ? (
                <DesignLightbox
                    imageUrl={imageUrl}
                    alt={active.summary}
                    onClose={() => setLightboxOpen(false)}
                />
            ) : null}
        </Card>
    );
}
