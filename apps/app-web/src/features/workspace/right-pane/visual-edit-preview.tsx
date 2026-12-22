import { useRef, useState, type PointerEvent } from "react";
import {
    visualEditRefSchema,
    screenshotConfirmRequestSchema,
    screenshotConfirmResponseSchema,
} from "@app-builder/contracts";
import { Modal } from "../../../components/ui/modal.js";
import { Button } from "../../../components/ui/button.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { apiRequest } from "../../../lib/api-client.js";
import { errorCode } from "../../../lib/error-messages.js";
import { randomUuid } from "../../../lib/uuid.js";
import type { VisualEditLocator } from "../types/workspace-model.js";
import {
    useVisualEditChannel,
    type CaptureRect,
    type CaptureResult,
} from "./visual-edit-channel.js";
import { workspaceProjectPath } from "./version-queries.js";

interface VisualEditPreviewProps {
    projectId: string;
    previewId: string;
    url: string;
    origin: string;
    heightClass: string;
    versionId: string;
    active: boolean;
    operationId?: string | null;
    onSelectLocator?: (locator: VisualEditLocator) => void;
}

function elementLocator(payload: unknown, versionId: string): VisualEditLocator | null {
    if (!payload || typeof payload !== "object") return null;
    const data = payload as Record<string, unknown>;
    if (data.versionId !== versionId) return null;
    const parsed = visualEditRefSchema.safeParse({
        sourceFile: data.sourceFile,
        sourceLine: data.line,
        sourceColumn: data.col,
        elementTag: data.componentName ?? data.selector,
        elementTextPreview: data.textPreview,
        versionId: data.versionId,
    });
    return parsed.success
        ? {
              ...parsed.data,
              sourceColumn: parsed.data.sourceColumn ?? 0,
              elementTextPreview: parsed.data.elementTextPreview ?? "",
          }
        : null;
}

function RegionPicker({
    onPick,
    onCancel,
}: {
    onPick: (rect: CaptureRect) => void;
    onCancel: () => void;
}) {
    const { t } = useI18n();
    const start = useRef<{ x: number; y: number } | null>(null);
    function point(event: PointerEvent<HTMLElement>) {
        const bounds = event.currentTarget.getBoundingClientRect();
        return {
            x: Math.min(bounds.width, Math.max(0, event.clientX - bounds.left)),
            y: Math.min(bounds.height, Math.max(0, event.clientY - bounds.top)),
        };
    }
    return (
        <div
            role="presentation"
            className="absolute inset-0 z-10 cursor-crosshair touch-none bg-black/10"
            onPointerDown={(event) => {
                start.current = point(event);
                event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerUp={(event) => {
                const first = start.current;
                if (!first) return;
                const last = point(event);
                const rect = {
                    x: Math.min(first.x, last.x),
                    y: Math.min(first.y, last.y),
                    width: Math.abs(first.x - last.x),
                    height: Math.abs(first.y - last.y),
                };
                if (rect.width > 1 && rect.height > 1) onPick(rect);
                else onCancel();
            }}
        >
            <Button
                autoFocus
                variant="secondary"
                className="absolute right-2 top-2"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={onCancel}
            >
                {t.common.cancel}
            </Button>
        </div>
    );
}

function useScreenshotUpload(
    projectId: string,
    operationId: string,
    dataUrl: string,
    onUploaded: () => void,
) {
    const { t } = useI18n();
    const key = useRef(randomUuid());
    const [pending, setPending] = useState(false);
    const [error, setError] = useState<string | null>(null);
    async function submit() {
        if (pending) return;
        setPending(true);
        setError(null);
        try {
            const body = screenshotConfirmRequestSchema.parse({
                confirmed: true,
                contentBase64: dataUrl.slice("data:image/png;base64,".length),
            });
            await apiRequest(
                `${workspaceProjectPath(projectId)}/operations/${encodeURIComponent(operationId)}/screenshot-confirm`,
                {
                    method: "POST",
                    body,
                    idempotencyKey: key.current,
                    schema: screenshotConfirmResponseSchema,
                },
            );
            onUploaded();
        } catch (cause) {
            setError(t.errors[errorCode(cause) ?? "INTERNAL_ERROR"]);
        } finally {
            setPending(false);
        }
    }
    return { pending, error, submit };
}

function ConfirmScreenshot({
    projectId,
    operationId,
    capture,
    onClose,
    onUploaded,
}: {
    projectId: string;
    operationId: string;
    capture: CaptureResult;
    onClose: () => void;
    onUploaded: () => void;
}) {
    const { t } = useI18n();
    const upload = useScreenshotUpload(projectId, operationId, capture.dataUrl, onUploaded);
    return (
        <Modal
            open
            onClose={() => {
                if (!upload.pending) onClose();
            }}
            closeLabel={t.common.close}
            title={t.preview.screenshotConfirmTitle}
            description={t.preview.screenshotConfirmBody}
            footer={
                <Button disabled={upload.pending} onClick={() => void upload.submit()}>
                    {upload.pending ? t.common.loading : t.common.confirm}
                </Button>
            }
        >
            <img
                src={capture.dataUrl}
                alt={t.preview.visualEditCapture}
                className="max-h-[55vh] w-full object-contain"
            />
            {upload.error ? <p role="alert">{upload.error}</p> : null}
        </Modal>
    );
}

function VisualEditToolbar({
    mode,
    canLocate,
    canCapture,
    uploaded,
    onToggleMode,
    onStartCapture,
}: {
    mode: boolean;
    canLocate: boolean;
    canCapture: boolean;
    uploaded: boolean;
    onToggleMode: () => void;
    onStartCapture: () => void;
}) {
    const { t } = useI18n();
    return (
        <div
            className="flex flex-wrap gap-1"
            onKeyDown={(event) => {
                if (event.key === "Escape" && mode) onToggleMode();
            }}
        >
            {canLocate ? (
                <Button aria-pressed={mode} variant="secondary" onClick={onToggleMode}>
                    {mode ? t.preview.visualEditActive : t.preview.visualEditToggle}
                </Button>
            ) : null}
            {canCapture ? (
                <Button variant="secondary" onClick={onStartCapture}>
                    {t.preview.visualEditCapture}
                </Button>
            ) : null}
            {uploaded ? <p role="status">{t.preview.screenshotUploaded}</p> : null}
        </div>
    );
}

function PreviewFrame({
    iframe,
    url,
    heightClass,
    picking,
    onCancelPick,
    onPick,
}: {
    iframe: React.RefObject<HTMLIFrameElement | null>;
    url: string;
    heightClass: string;
    picking: boolean;
    onCancelPick: () => void;
    onPick: (rect: CaptureRect) => void;
}) {
    const { t } = useI18n();
    return (
        <div className={`relative mx-auto min-h-0 flex-1 w-full ${heightClass}`}>
            <iframe
                ref={iframe}
                title={t.preview.iframeTitle}
                src={url}
                className="h-full w-full border-0"
                referrerPolicy="no-referrer"
                sandbox="allow-scripts allow-forms allow-same-origin allow-downloads allow-modals"
            />
            {picking ? <RegionPicker onCancel={onCancelPick} onPick={onPick} /> : null}
        </div>
    );
}

export function VisualEditPreview(props: VisualEditPreviewProps) {
    const iframe = useRef<HTMLIFrameElement | null>(null);
    const [picking, setPicking] = useState(false);
    const [uploaded, setUploaded] = useState(false);
    const edit = useVisualEditChannel({
        iframe,
        origin: props.origin,
        previewId: props.previewId,
        onLocate(payload) {
            const locator = elementLocator(payload, props.versionId);
            if (locator) props.onSelectLocator?.(locator);
        },
    });
    return (
        <div className="flex h-full min-h-0 flex-col gap-1">
            <VisualEditToolbar
                mode={edit.mode}
                canLocate={Boolean(props.onSelectLocator)}
                canCapture={Boolean(props.operationId)}
                uploaded={uploaded}
                onToggleMode={() => edit.changeMode(!edit.mode)}
                onStartCapture={() => setPicking(true)}
            />
            <PreviewFrame
                iframe={iframe}
                url={props.url}
                heightClass={props.heightClass}
                picking={picking && props.active}
                onCancelPick={() => setPicking(false)}
                onPick={(rect) => {
                    edit.captureRegion(rect);
                    setPicking(false);
                }}
            />
            {props.active && props.operationId && edit.capture ? (
                <ConfirmScreenshot
                    projectId={props.projectId}
                    operationId={props.operationId}
                    capture={edit.capture}
                    onClose={() => edit.setCapture(null)}
                    onUploaded={() => {
                        edit.setCapture(null);
                        setUploaded(true);
                    }}
                />
            ) : null}
        </div>
    );
}
