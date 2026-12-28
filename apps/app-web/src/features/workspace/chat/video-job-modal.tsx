import { useEffect, useRef, useState, type FormEvent } from "react";
import { Clapperboard } from "lucide-react";
import type {
    CreateVideoJobRequest,
    VideoAspectRatio,
    VideoResolution,
} from "@app-builder/contracts";
import { Button } from "../../../components/ui/button.js";
import { Modal } from "../../../components/ui/modal.js";
import { Select } from "../../../components/ui/select.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { errorMessage } from "../../../lib/error-messages.js";
import { randomUuid } from "../../../lib/uuid.js";

interface VideoJobModalProps {
    open: boolean;
    initialPrompt: string;
    firstFrameAssetId?: string;
    busy: boolean;
    error?: unknown;
    onClose: () => void;
    onSubmit: (request: CreateVideoJobRequest, idempotencyKey: string) => Promise<boolean>;
}

const DURATION_OPTIONS = [
    { value: "4", label: "4s" },
    { value: "5", label: "5s" },
    { value: "6", label: "6s" },
    { value: "8", label: "8s" },
    { value: "10", label: "10s" },
] as const;

const RESOLUTION_OPTIONS: ReadonlyArray<{ value: VideoResolution; label: string }> = [
    { value: "720p", label: "720p" },
    { value: "1080p", label: "1080p" },
];

const RATIO_OPTIONS: ReadonlyArray<{ value: VideoAspectRatio; label: string }> = [
    { value: "16:9", label: "16:9" },
    { value: "9:16", label: "9:16" },
    { value: "1:1", label: "1:1" },
];

function VideoSelectField<T extends string>(props: {
    label: string;
    value: T;
    options: ReadonlyArray<{ value: T; label: string }>;
    testId: string;
    onChange: (value: T) => void;
}) {
    return (
        <div className="space-y-1">
            <span className="block text-[11px] font-medium text-[var(--text-secondary)]">
                {props.label}
            </span>
            <Select
                value={props.value}
                onValueChange={props.onChange}
                options={props.options}
                ariaLabel={props.label}
                testId={props.testId}
                size="xs"
            />
        </div>
    );
}

function VideoParamsGrid(props: {
    durationSec: string;
    resolution: VideoResolution;
    aspectRatio: VideoAspectRatio;
    onDurationChange: (v: string) => void;
    onResolutionChange: (v: VideoResolution) => void;
    onRatioChange: (v: VideoAspectRatio) => void;
}) {
    const { t } = useI18n();
    return (
        <div className="grid grid-cols-3 gap-2">
            <VideoSelectField
                label={t.workspace.videoComposerDurationLabel}
                value={props.durationSec}
                options={DURATION_OPTIONS}
                testId="video-modal-duration"
                onChange={props.onDurationChange}
            />
            <VideoSelectField
                label={t.workspace.videoComposerResolutionLabel}
                value={props.resolution}
                options={RESOLUTION_OPTIONS}
                testId="video-modal-resolution"
                onChange={props.onResolutionChange}
            />
            <VideoSelectField
                label={t.workspace.videoComposerRatioLabel}
                value={props.aspectRatio}
                options={RATIO_OPTIONS}
                testId="video-modal-ratio"
                onChange={props.onRatioChange}
            />
        </div>
    );
}

function VideoModalActions(props: { busy: boolean; canSubmit: boolean; onClose: () => void }) {
    const { t } = useI18n();
    return (
        <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={props.onClose}>
                {t.common.cancel}
            </Button>
            <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={props.busy || !props.canSubmit}
                data-testid="video-modal-submit"
            >
                <Clapperboard className="h-3.5 w-3.5" />
                <span>{t.workspace.videoComposerSubmit}</span>
            </Button>
        </div>
    );
}

function useVideoJobForm(props: VideoJobModalProps) {
    const [prompt, setPrompt] = useState(props.initialPrompt);
    const [durationSec, setDurationSec] = useState("5");
    const [resolution, setResolution] = useState<VideoResolution>("720p");
    const [aspectRatio, setAspectRatio] = useState<VideoAspectRatio>("16:9");
    const [generateAudio, setGenerateAudio] = useState(false);
    const submitKeyRef = useRef<{ fp: string; key: string } | null>(null);

    useEffect(() => {
        if (props.open) {
            setPrompt(props.initialPrompt);
            submitKeyRef.current = null;
        }
    }, [props.open, props.initialPrompt]);

    async function handleSubmit(event: FormEvent) {
        event.preventDefault();
        if (!prompt.trim() || props.busy) return;
        const payload: CreateVideoJobRequest = {
            prompt: prompt.trim(),
            durationSec: Number(durationSec),
            resolution,
            aspectRatio,
            outputFormat: "mp4",
            generateAudio,
            ...(props.firstFrameAssetId ? { firstFrameAssetId: props.firstFrameAssetId } : {}),
        };
        const fp = JSON.stringify(payload);
        if (submitKeyRef.current?.fp !== fp) {
            submitKeyRef.current = { fp, key: randomUuid() };
        }
        const ok = await props.onSubmit(payload, submitKeyRef.current.key);
        if (ok) {
            submitKeyRef.current = null;
            props.onClose();
        }
    }

    return {
        prompt,
        setPrompt,
        durationSec,
        setDurationSec,
        resolution,
        setResolution,
        aspectRatio,
        setAspectRatio,
        generateAudio,
        setGenerateAudio,
        handleSubmit,
    };
}

function VideoPromptField(props: { value: string; onChange: (v: string) => void }) {
    const { t } = useI18n();
    return (
        <label className="block space-y-1">
            <span className="text-xs font-medium text-[var(--text-primary)]">
                {t.workspace.videoComposerPromptLabel}
            </span>
            <textarea
                rows={3}
                required
                maxLength={4000}
                value={props.value}
                onChange={(event) => props.onChange(event.target.value)}
                placeholder={t.workspace.videoComposerPromptPlaceholder}
                data-testid="video-modal-prompt"
                className="w-full resize-none rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
        </label>
    );
}

export function VideoJobModal(props: VideoJobModalProps) {
    const { t } = useI18n();
    const form = useVideoJobForm(props);
    return (
        <Modal
            open={props.open}
            title={t.workspace.videoComposerTitle}
            closeLabel={t.common.close}
            onClose={props.onClose}
        >
            <form className="space-y-3" onSubmit={(event) => void form.handleSubmit(event)}>
                <p className="text-xs text-[var(--text-secondary)]">
                    {t.workspace.videoComposerHint}
                </p>
                <VideoPromptField value={form.prompt} onChange={form.setPrompt} />
                <VideoParamsGrid
                    durationSec={form.durationSec}
                    resolution={form.resolution}
                    aspectRatio={form.aspectRatio}
                    onDurationChange={form.setDurationSec}
                    onResolutionChange={form.setResolution}
                    onRatioChange={form.setAspectRatio}
                />
                <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                    <input
                        type="checkbox"
                        checked={form.generateAudio}
                        onChange={(event) => form.setGenerateAudio(event.target.checked)}
                        className="rounded border-[var(--border-default)]"
                    />
                    <span>{t.workspace.videoComposerAudioLabel}</span>
                </label>
                {props.error ? (
                    <p
                        role="alert"
                        className="text-xs text-[var(--danger)]"
                        data-testid="video-modal-error"
                    >
                        {errorMessage(props.error, t)}
                    </p>
                ) : null}
                <VideoModalActions
                    busy={props.busy}
                    canSubmit={Boolean(form.prompt.trim())}
                    onClose={props.onClose}
                />
            </form>
        </Modal>
    );
}
