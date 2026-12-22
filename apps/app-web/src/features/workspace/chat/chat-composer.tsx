import { useRef, useState, type FormEvent, type RefObject } from "react";
import {
    appendInstructionRequestSchema,
    createMessageRequestSchema,
    createMessageResponseSchema,
    type OperationDetailResponse,
} from "@app-builder/contracts";
import { Button } from "../../../components/ui/button.js";
import { Modal } from "../../../components/ui/modal.js";
import { AttachmentTray } from "../../../components/attachments/attachment-tray.js";
import { useDraft } from "../../../stores/draft-store.js";
import { useI18n } from "../../../i18n/i18n-context.js";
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
    mutation: ChatMutation;
    blocked: boolean;
    inputRef: RefObject<HTMLTextAreaElement | null>;
}

function useSubmissionId() {
    const sendKey = useRef<{ fingerprint: string; id: string } | null>(null);
    const get = (payload: unknown) => {
        const fingerprint = JSON.stringify(payload);
        if (sendKey.current?.fingerprint !== fingerprint) {
            sendKey.current = { fingerprint, id: crypto.randomUUID() };
        }
        return sendKey.current.id;
    };
    return { get, reset: () => (sendKey.current = null) };
}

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
        const data = {
            content: draft.text.trim(),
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

type MessageContent = Pick<
    ReturnType<typeof createMessageRequestSchema.parse>,
    "content" | "assets" | "visualEditRef"
>;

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

function IdleModeToggle({
    composer,
    disabled,
}: {
    composer: ReturnType<typeof useSendMessage>;
    disabled: boolean;
}) {
    const { t } = useI18n();
    return (
        <div className="flex gap-2">
            <Button
                variant="secondary"
                aria-pressed={composer.mode === "build"}
                disabled={disabled}
                onClick={() => composer.setMode("build")}
            >
                {t.home.modeBuild}
            </Button>
            <Button
                variant="secondary"
                aria-pressed={composer.mode === "plan"}
                disabled={disabled}
                onClick={() => composer.setMode("plan")}
            >
                {t.home.modePlan}
            </Button>
        </div>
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
    if (!operation) return <IdleModeToggle composer={composer} disabled={disabled} />;
    return (
        <div className="flex flex-wrap gap-2">
            <Button
                variant="secondary"
                data-testid="mode-steer"
                disabled={disabled}
                aria-pressed={composer.draft.deliveryMode === "steer"}
                onClick={() => composer.update({ deliveryMode: "steer" })}
            >
                {t.workspace.steerMode}
            </Button>
            <Button
                variant="secondary"
                data-testid="mode-append"
                disabled={disabled}
                aria-pressed={composer.draft.deliveryMode === "append_at_safe_point"}
                onClick={() => composer.update({ deliveryMode: "append_at_safe_point" })}
            >
                {t.workspace.appendMode}
            </Button>
        </div>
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
                    onClick={() => {
                        close();
                        void send();
                    }}
                >
                    {t.workspace.pausedChoiceSteer}
                </Button>
                <Button variant="secondary" onClick={() => void control("resume")}>
                    {t.workspace.pausedChoiceContinue}
                </Button>
                <Button variant="danger" onClick={() => void control("stop")}>
                    {t.workspace.stopButton}
                </Button>
            </div>
        </Modal>
    );
}

function ComposerContext({ props }: { props: ComposerProps }) {
    const { t } = useI18n();
    return (
        <>
            {props.viewingVersionId && props.currentVersionId !== props.viewingVersionId ? (
                <div className="flex items-center gap-2 text-xs">
                    <span>{t.workspace.composerBaseHint}</span>
                    {props.onBackToLatest ? (
                        <Button variant="ghost" onClick={props.onBackToLatest}>
                            {t.workspace.composerBackToLatest}
                        </Button>
                    ) : null}
                </div>
            ) : null}
            {props.planArtifactRef ? (
                <div className="flex items-center gap-2 text-xs" data-testid="plan-ref-chip">
                    <span>
                        {t.workspace.planRefAttached} · {props.planArtifactRef}
                    </span>
                    {props.onClearPlanRef ? (
                        <Button variant="ghost" onClick={props.onClearPlanRef}>
                            {t.workspace.clearChip}
                        </Button>
                    ) : null}
                </div>
            ) : null}
            {props.visualEditLocator ? (
                <div className="flex items-center gap-2 text-xs">
                    <span>
                        {t.workspace.visualEditAttached} · {props.visualEditLocator.sourceFile}:
                        {props.visualEditLocator.sourceLine}
                    </span>
                    {props.onClearLocator ? (
                        <Button variant="ghost" onClick={props.onClearLocator}>
                            {t.workspace.clearChip}
                        </Button>
                    ) : null}
                </div>
            ) : null}
        </>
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
            className="w-full resize-y rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-2 text-sm"
        />
    );
}

export function ChatComposer(props: ComposerProps) {
    const { t } = useI18n();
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
        <form
            className="shrink-0 border-t border-[var(--border-default)] pt-2 space-y-2"
            onSubmit={submit}
        >
            <ComposerContext props={props} />
            <ComposerTextarea props={props} composer={composer} disabled={disabled} />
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
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
                <DeliveryModes
                    operation={props.operation}
                    composer={composer}
                    disabled={disabled}
                />
                <Button type="submit" disabled={!canSend}>
                    {t.workspace.composerSend}
                </Button>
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
