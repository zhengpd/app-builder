import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
    createMessageRequestSchema,
    createMessageResponseSchema,
    type CreateVideoJobRequest,
} from "@app-builder/contracts";
import { Button } from "../../../components/ui/button.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { ApiClientError } from "../../../lib/api-client.js";
import { errorCode, errorMessage } from "../../../lib/error-messages.js";
import { queryKeys } from "../../../lib/query-keys.js";
import { randomUuid } from "../../../lib/uuid.js";
import type { VisualEditLocator } from "../types/workspace-model.js";
import { ChatComposer } from "./chat-composer.js";
import {
    projectChatPath,
    useConversations,
    useMessages,
    useOperation,
    useChatStream,
    mergeMessages,
} from "./chat-data.js";
import { ChatInteractionCard } from "./chat-interaction.js";
import { useChatMutation } from "./chat-mutations.js";
import { ChatOperation, isTerminal } from "./chat-operation.js";
import { ConversationSelector } from "./conversation-selector.js";
import { MessageList } from "./message-list.js";
import { PlanHistoryModal } from "./plan-history-modal.js";
import { VideoJobModal } from "./video-job-modal.js";

interface ChatWorkspacePanelProps {
    projectId: string;
    activeOperationId?: string | null;
    currentVersionId?: string | null;
    viewingVersionId?: string | null;
    visualEditLocator?: VisualEditLocator | null;
    onClearLocator?: () => void;
    onBackToLatest?: () => void;
    onOpenPreview?: () => void;
    onOpenChanges?: () => void;
    onOpenQuality?: (target?: { candidateId?: string | null }) => void;
    onOpenVersions?: () => void;
}

function isChatBlocked(params: {
    selected: { status: string } | undefined;
    messagesPending: boolean;
    liveOperation: string;
    operationLoaded: boolean;
    active: { kind: string; status: string } | undefined;
    activeInConversation: boolean;
    composerMode: "build" | "plan";
}): boolean {
    const pausedPlan = params.active?.status === "paused" && params.composerMode === "plan";
    return (
        !params.selected ||
        params.selected.status === "archived" ||
        params.messagesPending ||
        Boolean(params.liveOperation && !params.operationLoaded) ||
        Boolean(
            params.active &&
            !pausedPlan &&
            (params.active.kind === "restore" || !params.activeInConversation),
        )
    );
}

function getPlanActionGates(params: {
    selected: { status: string } | undefined;
    messagesPending: boolean;
    liveOperation: string;
    operationLoaded: boolean;
    active: { kind: string; status: string } | undefined;
    mutationBusy: boolean;
}): { reviseDisabled: boolean; startBuildDisabled: boolean } {
    const baseDisabled =
        !params.selected ||
        params.selected.status === "archived" ||
        params.messagesPending ||
        Boolean(params.liveOperation && !params.operationLoaded) ||
        params.mutationBusy;
    const pausedBuild = params.active?.kind === "build" && params.active.status === "paused";
    return {
        reviseDisabled: baseDisabled || Boolean(params.active && !pausedBuild),
        startBuildDisabled: baseDisabled || Boolean(params.active),
    };
}

function pickConversation<T extends { id: string; status: string }>(
    list: readonly T[] | undefined,
    selectedId: string,
): T | undefined {
    return (
        list?.find((item) => item.id === selectedId) ??
        list?.find((item) => item.status === "active") ??
        list?.[0]
    );
}

function useWorkspaceChat(props: ChatWorkspacePanelProps, composerMode: "build" | "plan") {
    const [selectedId, setSelectedId] = useState("");
    const [createdOperation, setCreatedOperation] = useState("");
    const mutation = useChatMutation(props.projectId);
    const conversations = useConversations(props.projectId);
    const selected = pickConversation(conversations.data, selectedId);
    const messages = useMessages(props.projectId, selected?.id ?? "");
    const fetchedMessages = messages.data?.pages.flatMap((page) => page.data) ?? [];
    const latestInConv = messages.data?.pages[0]?.data.findLast((m) => m.operationId)?.operationId;
    const liveOperation = props.activeOperationId || createdOperation;
    const operation = useOperation(props.projectId, liveOperation || latestInConv || "");
    const streamState = useChatStream(props.projectId, operation.data?.eventCursor);
    const active =
        operation.data && !isTerminal(operation.data.status) ? operation.data : undefined;
    const activeInConv = active?.conversationId
        ? active.conversationId === selected?.id
        : fetchedMessages.some((item) => item.operationId === active?.id);
    const gateInput = {
        selected,
        messagesPending: messages.isPending,
        liveOperation,
        operationLoaded: Boolean(operation.data),
        active,
    };
    const blocked = isChatBlocked({
        ...gateInput,
        activeInConversation: activeInConv,
        composerMode,
    });
    const planGates = getPlanActionGates({ ...gateInput, mutationBusy: mutation.busy });
    const select = (id: string) => {
        setSelectedId(id);
        setCreatedOperation("");
    };
    return {
        conversations,
        selected,
        select,
        messages,
        mutation,
        operation,
        ...streamState,
        blocked,
        planGates,
        instructionOperation: activeInConv ? active : undefined,
        displayed: mergeMessages(fetchedMessages, streamState.stream.messages, selected?.id ?? ""),
        setCreatedOperation,
    };
}

type WorkspaceChat = ReturnType<typeof useWorkspaceChat>;

function QueryError({ error, retry }: { error?: unknown; retry: () => void }) {
    const { t } = useI18n();
    const traceId = error instanceof ApiClientError ? error.traceId : undefined;
    return (
        <div role="alert" className="flex items-center justify-between gap-2 text-xs">
            <span className="min-w-0 text-[var(--danger)]">
                {error ? errorMessage(error, t) : t.errors.INTERNAL_ERROR}
                {traceId ? (
                    <code className="ml-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                        #{traceId}
                    </code>
                ) : null}
            </span>
            <Button size="xs" onClick={retry} variant="secondary">
                {t.common.retry}
            </Button>
        </div>
    );
}

function ChatErrorBanner({ error, projectId }: { error: unknown; projectId: string }) {
    const { t } = useI18n();
    const client = useQueryClient();
    const retryMs = error instanceof ApiClientError ? (error.retryAfterMs ?? 0) : 0;
    const [remainingSec, setRemainingSec] = useState(() => Math.ceil(retryMs / 1000));

    useEffect(() => {
        const initial = Math.ceil(retryMs / 1000);
        setRemainingSec(initial);
        if (initial <= 0) return;
        const timer = window.setInterval(() => {
            setRemainingSec((sec) => (sec > 1 ? sec - 1 : 0));
        }, 1000);
        return () => window.clearInterval(timer);
    }, [retryMs, error]);

    if (!error) return null;
    const code = errorCode(error) ?? "INTERNAL_ERROR";
    const traceId = error instanceof ApiClientError ? error.traceId : undefined;
    const isRateLimit = error instanceof ApiClientError && error.status === 429;
    const isBaseStale = code === "BASE_VERSION_STALE";
    return (
        <div
            role="alert"
            data-testid="chat-error-banner"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50/50 px-2.5 py-1.5 text-xs text-[var(--danger)]"
        >
            <span>
                {isRateLimit && remainingSec > 0
                    ? `${t.workspace.rateLimitCountdown} ${remainingSec}s`
                    : t.errors[code]}
                {traceId ? (
                    <code className="ml-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                        #{traceId}
                    </code>
                ) : null}
            </span>
            {isBaseStale ? (
                <Button
                    variant="secondary"
                    onClick={() =>
                        void client.invalidateQueries({ queryKey: queryKeys.project(projectId) })
                    }
                >
                    {t.workspace.baseVersionStaleAction}
                </Button>
            ) : null}
        </div>
    );
}

function TimelineFooter({
    props,
    chat,
    ui,
}: {
    props: ChatWorkspacePanelProps;
    chat: WorkspaceChat;
    ui: PanelFocus;
}) {
    const { operation, mutation } = chat;
    if (!operation.data) return null;
    if (
        operation.data.conversationId &&
        chat.selected &&
        operation.data.conversationId !== chat.selected.id
    ) {
        return null;
    }
    const archived = chat.selected?.status === "archived";
    const hasDeliveryMessage = chat.displayed.some(
        (m) => m.type === "delivery_result" && m.operationId === operation.data?.id,
    );
    const hasDesignCardMessage = chat.displayed.some(
        (m) => m.type === "design_card" && m.operationId === operation.data?.id,
    );
    return (
        <div className="space-y-3 pt-1">
            <ChatOperation
                {...props}
                operation={operation.data}
                mutation={mutation}
                streamSteps={chat.stream.steps}
                stepStartedAt={chat.stepStartedAt}
                hasDeliveryMessage={hasDeliveryMessage}
                hasDesignCardMessage={hasDesignCardMessage}
                onOperationCreated={chat.setCreatedOperation}
            />
            {operation.data.interactions?.map((interaction) => (
                <ChatInteractionCard
                    key={interaction.id}
                    {...props}
                    interaction={interaction}
                    mutation={mutation}
                    disabled={archived}
                    activePlanRef={ui.planArtifactRef}
                    activePlanMode={ui.composerMode}
                    revise={(id) => ui.focusWithPlan("plan", id)}
                />
            ))}
        </div>
    );
}

function ChatHeaderBar({
    props,
    chat,
    onSelectConversation,
    onOpenPlans,
}: {
    props: ChatWorkspacePanelProps;
    chat: WorkspaceChat;
    onSelectConversation: (id: string) => void;
    onOpenPlans: () => void;
}) {
    return (
        <div className="border-b border-[var(--border-default)] pb-2.5">
            {chat.conversations.isError ? (
                <QueryError
                    error={chat.conversations.error}
                    retry={() => void chat.conversations.refetch()}
                />
            ) : (
                <ConversationSelector
                    {...props}
                    conversations={chat.conversations.data ?? []}
                    selected={chat.selected}
                    select={onSelectConversation}
                    mutation={chat.mutation}
                    onOpenPlans={onOpenPlans}
                />
            )}
        </div>
    );
}

function ChatMessagesSection({
    props,
    chat,
    ui,
}: {
    props: ChatWorkspacePanelProps;
    chat: WorkspaceChat;
    ui: PanelFocus;
}) {
    const { t } = useI18n();
    if (chat.messages.isError) {
        return (
            <QueryError error={chat.messages.error} retry={() => void chat.messages.refetch()} />
        );
    }
    const op = chat.operation.data;
    const footerKey = op
        ? `${op.id}:${op.status}:${op.phase ?? ""}:${op.interactions?.length ?? 0}:${chat.stream.steps.length}`
        : "";
    const submitDesignAction = async (payload: {
        content: string;
        mode: "build" | "plan";
        approvedDesignArtifactId?: string;
        parentDesignArtifactId?: string;
    }): Promise<boolean> => {
        const convId = chat.selected?.id;
        if (!convId) return false;
        const clientMessageId = randomUuid();
        // Both implementing and redesigning anchor to currentVersionId (not a historical viewingVersionId)
        // so server-side BASE_VERSION_STALE validation aligns with the live build base.
        const baseVersionId = props.currentVersionId ?? undefined;
        const parsed = createMessageRequestSchema.safeParse({
            ...payload,
            clientMessageId,
            baseVersionId,
            expectedCurrentVersionId: props.currentVersionId ?? null,
        });
        if (!parsed.success) return false;
        const path = `${projectChatPath(props.projectId)}/conversations/${encodeURIComponent(convId)}/messages`;
        const res = await chat.mutation.submit({ path, body: parsed.data, key: clientMessageId });
        const response = createMessageResponseSchema.safeParse(res);
        if (response.success && response.data.operationId) {
            chat.setCreatedOperation(response.data.operationId);
            return true;
        }
        return false;
    };
    const embedVideo = async (assetId: string) => {
        const convId = chat.selected?.id;
        if (!convId) return;
        const clientMessageId = randomUuid();
        const parsed = createMessageRequestSchema.safeParse({
            content: t.workspace.videoCardEmbedPrompt,
            mode: "build",
            clientMessageId,
            assets: [{ assetId, usageKind: "web_asset" }],
            baseVersionId: props.currentVersionId ?? undefined,
            expectedCurrentVersionId: props.currentVersionId ?? null,
        });
        if (!parsed.success) return;
        const path = `${projectChatPath(props.projectId)}/conversations/${encodeURIComponent(convId)}/messages`;
        const res = await chat.mutation.submit({ path, body: parsed.data, key: clientMessageId });
        const response = createMessageResponseSchema.safeParse(res);
        if (response.success && response.data.operationId) {
            chat.setCreatedOperation(response.data.operationId);
        }
    };
    const cancelVideoJob = async (jobId: string) => {
        const path = `${projectChatPath(props.projectId)}/video-jobs/${encodeURIComponent(jobId)}/cancel`;
        await chat.mutation.submit({ path, body: {}, key: randomUuid() });
    };
    const reviseVideoJob = async (
        parentJobId: string,
        prompt: string,
        options?: {
            durationSec: number;
            resolution: "720p" | "1080p";
            aspectRatio: "16:9" | "9:16" | "1:1";
            generateAudio: boolean;
            firstFrameAssetId?: string | null;
        },
    ): Promise<boolean> => {
        const convId = chat.selected?.id;
        if (!convId) return false;
        const key = randomUuid();
        const path = `${projectChatPath(props.projectId)}/conversations/${encodeURIComponent(convId)}/video-jobs`;
        const res = await chat.mutation.submit({
            path,
            body: {
                prompt,
                durationSec: options?.durationSec ?? 5,
                resolution: options?.resolution ?? "720p",
                aspectRatio: options?.aspectRatio ?? "16:9",
                outputFormat: "mp4",
                generateAudio: options?.generateAudio ?? false,
                ...(options?.firstFrameAssetId
                    ? { firstFrameAssetId: options.firstFrameAssetId }
                    : {}),
                parentJobId,
                clientRequestId: key,
            },
            key,
        });
        return Boolean(res);
    };
    return (
        <MessageList
            key={chat.selected?.id}
            projectId={props.projectId}
            footerOperationId={op?.id ?? null}
            messages={chat.displayed}
            loadingInitial={chat.messages.isPending}
            hasEarlier={chat.messages.hasNextPage}
            loadingEarlier={chat.messages.isFetchingNextPage}
            loadEarlier={() => chat.messages.fetchNextPage()}
            footerKey={footerKey}
            footer={<TimelineFooter props={props} chat={chat} ui={ui} />}
            actions={{
                onRevisePlan: (id) => ui.focusWithPlan("plan", id),
                onStartBuildFromPlan: (id) => ui.focusWithPlan("build", id),
                revisePlanDisabled: chat.planGates.reviseDisabled,
                startBuildDisabled: chat.planGates.startBuildDisabled,
                activePlanRef: ui.planArtifactRef,
                activePlanMode: ui.composerMode,
                onImplementDesign: (artifactId) =>
                    void submitDesignAction({
                        content: t.workspace.designCardImplementPrompt,
                        mode: "build",
                        approvedDesignArtifactId: artifactId,
                    }),
                onRedesign: (parentArtifactId, feedback) =>
                    submitDesignAction({
                        content: feedback,
                        // Read-only design preview uses plan mode so it never acquires or collides with build write locks.
                        mode: "plan",
                        parentDesignArtifactId: parentArtifactId,
                    }),
                implementDesignDisabled: chat.planGates.startBuildDisabled,
                redesignDisabled: chat.planGates.reviseDisabled,
                onCancelVideoJob: cancelVideoJob,
                onEmbedVideo: embedVideo,
                onReviseVideo: reviseVideoJob,
                embedVideoDisabled: chat.planGates.startBuildDisabled,
                videoActionDisabled:
                    chat.mutation.busy || !chat.selected || chat.selected.status === "archived",
                onOpenPreview: props.onOpenPreview,
                onOpenChanges: props.onOpenChanges,
                onOpenQuality: props.onOpenQuality,
                onOpenVersions: props.onOpenVersions,
            }}
        />
    );
}

function usePanelFocus() {
    const [composerMode, setComposerMode] = useState<"build" | "plan">("build");
    const [planArtifactRef, setPlanArtifactRef] = useState<string | null>(null);
    const [plansOpen, setPlansOpen] = useState(false);
    const [videoModal, setVideoModal] = useState<{
        open: boolean;
        prompt: string;
        firstFrameAssetId?: string;
    }>({ open: false, prompt: "" });
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const focusWithPlan = (mode: "plan" | "build", artifactId: string | null) => {
        setComposerMode(mode);
        setPlanArtifactRef(artifactId);
        inputRef.current?.focus();
    };
    return {
        composerMode,
        setComposerMode,
        planArtifactRef,
        setPlanArtifactRef,
        plansOpen,
        setPlansOpen,
        videoModal,
        setVideoModal,
        inputRef,
        focusWithPlan,
    };
}

type PanelFocus = ReturnType<typeof usePanelFocus>;

function ChatConnectionNotices({ chat }: { chat: WorkspaceChat }) {
    const { t } = useI18n();
    return (
        <>
            {chat.connection === "reconnecting" ? (
                <p role="status" className="text-xs text-[var(--text-muted)]">
                    {t.errors.STREAM_INTERRUPTED}
                </p>
            ) : null}
            {chat.operation.isError ? (
                <QueryError
                    error={chat.operation.error}
                    retry={() => void chat.operation.refetch()}
                />
            ) : null}
        </>
    );
}

export function ChatWorkspacePanel(props: ChatWorkspacePanelProps) {
    const { t } = useI18n();
    const ui = usePanelFocus();
    const chat = useWorkspaceChat(props, ui.composerMode);
    const selectConversation = (id: string) => {
        chat.select(id);
        ui.setPlanArtifactRef(null);
    };
    const submitVideoJob = async (
        request: CreateVideoJobRequest,
        idempotencyKey?: string,
    ): Promise<boolean> => {
        const convId = chat.selected?.id;
        if (!convId) return false;
        const key = idempotencyKey ?? randomUuid();
        const path = `${projectChatPath(props.projectId)}/conversations/${encodeURIComponent(convId)}/video-jobs`;
        const res = await chat.mutation.submit({
            path,
            body: { ...request, clientRequestId: key },
            key,
        });
        return Boolean(res);
    };
    const videoDisabled =
        !chat.selected || chat.selected.status === "archived" || chat.messages.isPending;
    return (
        <section
            className="flex h-full min-h-0 flex-1 flex-col gap-2.5 border-r border-[var(--border-default)] bg-[var(--bg-surface)] p-3"
            aria-label={t.workspace.conversationTitle}
        >
            <ChatHeaderBar
                props={props}
                chat={chat}
                onSelectConversation={selectConversation}
                onOpenPlans={() => ui.setPlansOpen(true)}
            />
            <ChatConnectionNotices chat={chat} />
            <ChatMessagesSection props={props} chat={chat} ui={ui} />
            <ChatErrorBanner error={chat.mutation.error} projectId={props.projectId} />
            <ChatComposer
                {...props}
                conversationId={chat.selected?.id ?? ""}
                operation={chat.instructionOperation}
                mode={ui.composerMode}
                onModeChange={ui.setComposerMode}
                planArtifactRef={ui.planArtifactRef}
                onClearPlanRef={() => ui.setPlanArtifactRef(null)}
                mutation={chat.mutation}
                inputRef={ui.inputRef}
                onOperationCreated={chat.setCreatedOperation}
                onOpenVideoModal={(prompt, firstFrameAssetId) =>
                    ui.setVideoModal({ open: true, prompt, firstFrameAssetId })
                }
                onQuickVideoJob={submitVideoJob}
                videoDisabled={videoDisabled}
                blocked={chat.blocked}
            />
            <VideoJobModal
                open={ui.videoModal.open}
                initialPrompt={ui.videoModal.prompt}
                firstFrameAssetId={ui.videoModal.firstFrameAssetId}
                busy={chat.mutation.busy}
                error={chat.mutation.error}
                onClose={() => ui.setVideoModal({ open: false, prompt: "" })}
                onSubmit={submitVideoJob}
            />
            <PlanHistoryModal
                projectId={props.projectId}
                open={ui.plansOpen}
                onClose={() => ui.setPlansOpen(false)}
                onRevise={(id) => ui.focusWithPlan("plan", id)}
                onStartBuild={(id) => ui.focusWithPlan("build", id)}
                reviseDisabled={chat.planGates.reviseDisabled}
                startBuildDisabled={chat.planGates.startBuildDisabled}
                activePlanRef={ui.planArtifactRef}
                activePlanMode={ui.composerMode}
            />
        </section>
    );
}
