import { useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { Clapperboard, Crosshair, FileText, History, Send, X } from "lucide-react";
import {
    appendInstructionRequestSchema,
    createMessageRequestSchema,
    createMessageResponseSchema,
    type CreateVideoJobRequest,
    type OperationDetailResponse,
} from "@app-builder/contracts";
import { Button } from "../../../components/ui/button.js";
import { Modal } from "../../../components/ui/modal.js";
import { Select } from "../../../components/ui/select.js";
import { SegmentedControl } from "../../../components/ui/tabs.js";
import { AttachmentTray } from "../../../components/attachments/attachment-tray.js";
import { useDraft } from "../../../stores/draft-store.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { randomUuid } from "../../../lib/uuid.js";
import { projectChatPath } from "./chat-data.js";
import type { VisualEditLocator } from "../types/workspace-model.js";
import type { ChatMutation } from "./chat-mutations.js";

export interface ComposerProps {
    projectId: string;
    conversationId: string;
    operation: OperationDetailResponse | undefined;
    currentVersionId?: string | null;
    viewingVersionId?: string | null;
    visualEditLocator?: VisualEditLocator | null;
    planArtifactRef?: string | null;
    mode?: "build" | "plan";
    onModeChange?: (mode: "build" | "plan") => void;
    onClearLocator?: () => void;
    onClearPlanRef?: () => void;
    onBackToLatest?: () => void;
    onOperationCreated: (id: string) => void;
    onOpenVideoModal?: (initialPrompt: string, firstFrameAssetId?: string) => void;
    onQuickVideoJob?: (request: CreateVideoJobRequest, idempotencyKey: string) => Promise<boolean>;
    videoDisabled?: boolean;
    mutation: ChatMutation;
    blocked: boolean;
    inputRef: RefObject<HTMLTextAreaElement | null>;
}

function useSubmissionId() {
    const sendKey = useRef<{ fingerprint: string; id: string } | null>(null);
    const get = (payload: unknown) => {
        const fingerprint = JSON.stringify(payload);
        if (sendKey.current?.fingerprint !== fingerprint) {
            sendKey.current = { fingerprint, id: randomUuid() };
        }
        return sendKey.current.id;
    };
    return { get, reset: () => (sendKey.current = null) };
}

type MessageContent = Pick<
    ReturnType<typeof createMessageRequestSchema.parse>,
    "content" | "assets" | "visualEditRef"
>;

async function dispatchComposerMessage(
    props: ComposerProps,
    data: MessageContent,
    mode: "build" | "plan",
    deliveryMode: "steer" | "append_at_safe_point",
    resumeIfPaused: boolean,
    getId: (payload: unknown) => string,
) {
    const asPlan = Boolean(
        props.operation?.status === "paused" && mode === "plan" && !resumeIfPaused,
    );
    if (props.operation && !asPlan) {
        return sendInstruction(props, data, deliveryMode, resumeIfPaused, getId);
    }
    return createMessage(props, data, mode, getId, projectChatPath(props.projectId));
}

const EXPLICIT_VIDEO_EXCLUDE =
    /(?:存在哪里|如何存储|怎么存|为什么需要|实现原理|视频网站|视频播放器|video\s+player|video\s+platform|video\s+app)/iu;
const EXPLICIT_VIDEO_ZH =
    /(?:(?:帮我|给我|先|再)?(?:生成|制作|做|来)(?:一个|一段|一条|一版)?(?:(?:\d+秒|手冲|产品|品牌|开场|背景|宣传|展示|氛围|动态|首屏)[^，。！？\n]{0,20})?视频(?:看看|素材|片段|背景)?|图生视频|文生视频)/iu;
const EXPLICIT_VIDEO_EN =
    /(?:(?:generate|create|make)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:\d+\s*s(?:ec)?\s+)?(?:(?:hero|background|promo|product|intro|short)\s+){0,3}video\b|\btext[- ]to[- ]video\b|\bimage[- ]to[- ]video\b)/iu;

function isExplicitVideoIntent(text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed || EXPLICIT_VIDEO_EXCLUDE.test(trimmed)) return false;
    return EXPLICIT_VIDEO_ZH.test(trimmed) || EXPLICIT_VIDEO_EN.test(trimmed);
}

function useSendMessage(props: ComposerProps) {
    const { draft, update } = useDraft(props.projectId);
    const [internalMode, setInternalMode] = useState<"build" | "plan">("build");
    const mode = props.mode ?? internalMode;
    const setMode = (next: "build" | "plan") => {
        setInternalMode(next);
        props.onModeChange?.(next);
    };
    const pending = useRef(false);
    const [attachmentPending, setAttachmentPending] = useState(false);
    const submissionId = useSubmissionId();
    async function send(resumeIfPaused = false) {
        if (pending.current || props.blocked || !draft.text.trim()) return;
        const trimmed = draft.text.trim();
        if (
            mode !== "plan" &&
            !props.videoDisabled &&
            !props.operation &&
            !props.planArtifactRef &&
            !props.visualEditLocator &&
            trimmed.length <= 4000 &&
            props.onQuickVideoJob &&
            isExplicitVideoIntent(trimmed)
        ) {
            const firstImg = draft.attachments[0]?.assetId;
            const req: CreateVideoJobRequest = {
                prompt: trimmed,
                durationSec: 5,
                resolution: "720p",
                aspectRatio: "16:9",
                outputFormat: "mp4",
                generateAudio: false,
                ...(firstImg ? { firstFrameAssetId: firstImg } : {}),
            };
            const key = submissionId.get({ kind: "video_quick", req });
            const ok = await props.onQuickVideoJob(req, key);
            if (ok) {
                submissionId.reset();
                update({ text: "", attachments: [] });
            }
            return;
        }
        const data = {
            content: trimmed,
            assets: draft.attachments.map(({ assetId, usageKind }) => ({ assetId, usageKind })),
            visualEditRef: props.visualEditLocator ?? undefined,
        };
        const result = await dispatchComposerMessage(
            props,
            data,
            mode,
            draft.deliveryMode,
            resumeIfPaused,
            submissionId.get,
        );
        if (!result) return;
        const parsed = createMessageResponseSchema.safeParse(result);
        if (parsed.success && parsed.data.operationId)
            props.onOperationCreated(parsed.data.operationId);
        submissionId.reset();
        update({ text: "", attachments: [] });
        props.onClearLocator?.();
        props.onClearPlanRef?.();
    }
    const updatePending = (value: boolean) => {
        pending.current = value;
        setAttachmentPending(value);
    };
    return { draft, update, mode, setMode, attachmentPending, updatePending, send };
}

async function sendInstruction(
    props: ComposerProps,
    data: MessageContent,
    deliveryMode: "steer" | "append_at_safe_point",
    resumeIfPaused: boolean,
    getId: (payload: unknown) => string,
) {
    const operation = props.operation;
    if (!operation) return;
    const path = `${projectChatPath(props.projectId)}/operations/${encodeURIComponent(operation.id)}/instructions`;
    const payload = {
        ...data,
        deliveryMode: resumeIfPaused ? ("steer" as const) : deliveryMode,
        resumeIfPaused,
    };
    const id = getId({ path, payload });
    const parsed = appendInstructionRequestSchema.safeParse({ ...payload, clientSubmitId: id });
    if (parsed.success) return props.mutation.submit({ path, body: parsed.data, key: id });
}

async function createMessage(
    props: ComposerProps,
    data: MessageContent,
    mode: "plan" | "build",
    getId: (payload: unknown) => string,
    base: string,
) {
    const path = `${base}/conversations/${encodeURIComponent(props.conversationId)}/messages`;
    const payload = {
        ...data,
        mode,
        baseVersionId: props.viewingVersionId ?? props.currentVersionId ?? undefined,
        expectedCurrentVersionId: props.currentVersionId ?? null,
        approvedPlanArtifactId: props.planArtifactRef ?? undefined,
    };
    const id = getId({ path, payload });
    const parsed = createMessageRequestSchema.safeParse({ ...payload, clientMessageId: id });
    if (parsed.success) return props.mutation.submit({ path, body: parsed.data, key: id });
}

function IdleModeSelect({
    mode,
    onChange,
    disabled,
}: {
    mode: "build" | "plan";
    onChange: (mode: "build" | "plan") => void;
    disabled: boolean;
}) {
    const { t } = useI18n();
    return (
        <Select
            ariaLabel={t.home.modeBuild}
            value={mode}
            onValueChange={onChange}
            disabled={disabled}
            size="xs"
            className="border-transparent bg-[var(--bg-subtle)]/90 shadow-none hover:border-[var(--border-default)]"
            popupClassName="min-w-52"
            options={[
                { value: "build", label: t.home.modeBuild, description: t.workspace.modeBuildDesc },
                { value: "plan", label: t.home.modePlan, description: t.workspace.modePlanDesc },
            ]}
        />
    );
}

function DeliveryModes({
    operation,
    composer,
    disabled,
}: {
    operation: ComposerProps["operation"];
    composer: ReturnType<typeof useSendMessage>;
    disabled: boolean;
}) {
    const { t } = useI18n();
    if (!operation) {
        return (
            <IdleModeSelect mode={composer.mode} onChange={composer.setMode} disabled={disabled} />
        );
    }
    return (
        <SegmentedControl
            ariaLabel={t.workspace.deliveryModeLabel}
            value={composer.draft.deliveryMode}
            onChange={(deliveryMode) => composer.update({ deliveryMode })}
            disabled={disabled}
            options={[
                {
                    value: "steer",
                    label: t.workspace.steerMode,
                    title: t.workspace.steerModeHint,
                    testId: "mode-steer",
                },
                {
                    value: "append_at_safe_point",
                    label: t.workspace.appendMode,
                    title: t.workspace.appendModeHint,
                    testId: "mode-append",
                },
            ]}
        />
    );
}

function PausedChoices({
    props,
    send,
    close,
}: {
    props: ComposerProps;
    send: () => Promise<void>;
    close: () => void;
}) {
    const { t } = useI18n();
    const operationPath = `${projectChatPath(props.projectId)}/operations/${encodeURIComponent(props.operation?.id ?? "")}`;
    async function control(action: "resume" | "stop") {
        close();
        await props.mutation.submit({ path: `${operationPath}/${action}` });
    }
    return (
        <Modal
            open
            onClose={close}
            closeLabel={t.common.close}
            title={t.workspace.pausedModalTitle}
        >
            <div className="flex flex-wrap gap-2">
                <Button
                    size="sm"
                    onClick={() => {
                        close();
                        void send();
                    }}
                >
                    {t.workspace.pausedChoiceSteer}
                </Button>
                <Button variant="secondary" size="sm" onClick={() => void control("resume")}>
                    {t.workspace.pausedChoiceContinue}
                </Button>
                <Button variant="danger" size="sm" onClick={() => void control("stop")}>
                    {t.workspace.stopButton}
                </Button>
            </div>
        </Modal>
    );
}

function ContextChip({
    icon,
    label,
    title,
    tone = "accent",
    onClear,
    clearLabel,
    testId,
}: {
    icon: ReactNode;
    label: string;
    title?: string;
    tone?: "accent" | "warning";
    onClear?: () => void;
    clearLabel: string;
    testId?: string;
}) {
    const cls =
        tone === "warning"
            ? "border-amber-200/90 bg-amber-50/80 text-[var(--warning)]"
            : "border-blue-200/80 bg-[var(--accent-subtle)] text-[var(--accent)]";
    return (
        <span
            data-testid={testId}
            title={title}
            className={`inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium ${cls}`}
        >
            {icon}
            <span className="truncate">{label}</span>
            {onClear ? (
                <button
                    type="button"
                    aria-label={clearLabel}
                    onClick={onClear}
                    className="rounded p-0.5 transition-colors hover:bg-black/5 cursor-pointer"
                >
                    <X className="h-3 w-3" />
                </button>
            ) : null}
        </span>
    );
}

function ComposerContext({ props }: { props: ComposerProps }) {
    const { t } = useI18n();
    const isHistorical = Boolean(
        props.viewingVersionId && props.currentVersionId !== props.viewingVersionId,
    );
    if (!isHistorical && !props.planArtifactRef && !props.visualEditLocator) return null;
    const shortPlanId = props.planArtifactRef ? props.planArtifactRef.slice(-6) : "";
    return (
        <div className="flex flex-wrap items-center gap-1.5 px-3 pt-2.5">
            {isHistorical ? (
                <ContextChip
                    tone="warning"
                    icon={<History className="h-3 w-3 shrink-0" />}
                    label={t.workspace.composerBaseHint}
                    clearLabel={t.workspace.composerBackToLatest}
                    onClear={props.onBackToLatest}
                />
            ) : null}
            {props.planArtifactRef ? (
                <ContextChip
                    testId="plan-ref-chip"
                    icon={<FileText className="h-3 w-3 shrink-0" />}
                    label={`${props.mode === "build" ? t.workspace.planBuildAttached : t.workspace.planRefAttached} #${shortPlanId}`}
                    title={props.planArtifactRef}
                    clearLabel={t.workspace.clearChip}
                    onClear={props.onClearPlanRef}
                />
            ) : null}
            {props.visualEditLocator ? (
                <ContextChip
                    icon={<Crosshair className="h-3 w-3 shrink-0" />}
                    label={`${props.visualEditLocator.sourceFile}:${props.visualEditLocator.sourceLine}`}
                    clearLabel={t.workspace.clearChip}
                    onClear={props.onClearLocator}
                />
            ) : null}
        </div>
    );
}

function ComposerTextarea({
    props,
    composer,
    disabled,
}: {
    props: ComposerProps;
    composer: ReturnType<typeof useSendMessage>;
    disabled: boolean;
}) {
    const { t } = useI18n();
    return (
        <textarea
            ref={props.inputRef}
            data-testid="workspace-composer"
            aria-label={t.workspace.composerPlaceholder}
            placeholder={t.workspace.composerPlaceholder}
            value={composer.draft.text}
            disabled={disabled}
            rows={3}
            maxLength={props.operation ? 10000 : 20000}
            onChange={(event) => composer.update({ text: event.target.value })}
            onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                }
            }}
            className="w-full resize-none border-0 bg-transparent px-3 pt-2.5 pb-1.5 text-[13px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
    );
}

function ComposerFooterBar({
    attachButton,
    props,
    composer,
    disabled,
    canSend,
}: {
    attachButton: ReactNode;
    props: ComposerProps;
    composer: ReturnType<typeof useSendMessage>;
    disabled: boolean;
    canSend: boolean;
}) {
    const { t } = useI18n();
    return (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-xl border-t border-[var(--bg-subtle)] bg-[var(--bg-canvas)]/70 px-2.5 py-2">
            <div className="flex items-center gap-1.5">
                {attachButton}
                {props.onOpenVideoModal ? (
                    <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={Boolean(props.videoDisabled) || props.mutation.busy}
                        data-testid="composer-video-button"
                        onClick={() =>
                            props.onOpenVideoModal?.(
                                composer.draft.text.trim(),
                                composer.draft.attachments[0]?.assetId,
                            )
                        }
                    >
                        <Clapperboard className="h-3.5 w-3.5" />
                        <span>{t.workspace.videoComposerButton}</span>
                    </Button>
                ) : null}
                <DeliveryModes
                    operation={props.operation}
                    composer={composer}
                    disabled={disabled}
                />
            </div>
            <Button type="submit" size="xs" disabled={!canSend}>
                <Send className="h-3 w-3" />
                <span>{t.workspace.composerSend}</span>
            </Button>
        </div>
    );
}

export function ChatComposer(props: ComposerProps) {
    const composer = useSendMessage(props);
    const [choosePaused, setChoosePaused] = useState(false);
    const disabled = props.blocked || props.mutation.busy;
    const canSend = !disabled && !composer.attachmentPending && Boolean(composer.draft.text.trim());
    function submit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!canSend) return;
        if (props.operation?.status === "paused" && composer.mode !== "plan") setChoosePaused(true);
        else void composer.send();
    }
    return (
        <form className="shrink-0 pt-1" onSubmit={submit}>
            <div className="composer-shell rounded-xl border border-[var(--border-strong)]/90 bg-[var(--bg-surface)] shadow-xs transition-all">
                <ComposerContext props={props} />
                <AttachmentTray
                    projectId={props.projectId}
                    attachments={composer.draft.attachments.map((asset) => ({
                        ...asset,
                        mimeType: "",
                    }))}
                    onChange={(attachments) => composer.update({ attachments })}
                    onPendingChange={composer.updatePending}
                    disabled={disabled}
                    maxFiles={props.operation ? 6 : 12}
                    renderFooter={(attachButton) => (
                        <ComposerFooterBar
                            attachButton={attachButton}
                            props={props}
                            composer={composer}
                            disabled={disabled}
                            canSend={canSend}
                        />
                    )}
                >
                    <ComposerTextarea props={props} composer={composer} disabled={disabled} />
                </AttachmentTray>
            </div>
            {choosePaused ? (
                <PausedChoices
                    props={props}
                    close={() => setChoosePaused(false)}
                    send={() => composer.send(true)}
                />
            ) : null}
        </form>
    );
}
