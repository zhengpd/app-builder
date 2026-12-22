import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "../../../components/ui/button.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { ApiClientError } from "../../../lib/api-client.js";
import { errorCode } from "../../../lib/error-messages.js";
import { queryKeys } from "../../../lib/query-keys.js";
import type { VisualEditLocator } from "../types/workspace-model.js";
import { ChatComposer } from "./chat-composer.js";
import {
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
    onOpenQuality?: () => void;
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
    const blocked = isChatBlocked({
        selected,
        messagesPending: messages.isPending,
        liveOperation,
        operationLoaded: Boolean(operation.data),
        active,
        activeInConversation: activeInConv,
        composerMode,
    });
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
        instructionOperation: activeInConv ? active : undefined,
        displayed: mergeMessages(fetchedMessages, streamState.stream.messages, selected?.id ?? ""),
        setCreatedOperation,
    };
}

type WorkspaceChat = ReturnType<typeof useWorkspaceChat>;

function QueryError({ retry }: { retry: () => void }) {
    const { t } = useI18n();
    return (
        <div role="alert" className="flex items-center justify-between gap-2 text-sm">
            <span>{t.errors.INTERNAL_ERROR}</span>
            <Button onClick={retry} variant="secondary">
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

function ChatProgress({
    props,
    chat,
    revise,
}: {
    props: ChatWorkspacePanelProps;
    chat: WorkspaceChat;
    revise: (artifactId: string | null) => void;
}) {
    const { t } = useI18n();
    const { operation, mutation } = chat;
    return (
        <div className="max-h-[35vh] shrink-0 space-y-2 overflow-auto">
            {chat.connection === "reconnecting" ? (
                <p role="status" className="text-xs">
                    {t.errors.STREAM_INTERRUPTED}
                </p>
            ) : null}
            {operation.isError ? <QueryError retry={() => void operation.refetch()} /> : null}
            {operation.data ? (
                <ChatOperation
                    {...props}
                    operation={operation.data}
                    mutation={mutation}
                    streamSteps={chat.stream.steps}
                    stepStartedAt={chat.stepStartedAt}
                    onOperationCreated={chat.setCreatedOperation}
                />
            ) : null}
            {operation.data?.interactions?.map((interaction) => (
                <ChatInteractionCard
                    key={interaction.id}
                    {...props}
                    interaction={interaction}
                    mutation={mutation}
                    revise={revise}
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
    const { t } = useI18n();
    return (
        <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
                {chat.conversations.isError ? (
                    <QueryError retry={() => void chat.conversations.refetch()} />
                ) : (
                    <ConversationSelector
                        {...props}
                        conversations={chat.conversations.data ?? []}
                        selected={chat.selected}
                        select={onSelectConversation}
                        mutation={chat.mutation}
                    />
                )}
            </div>
            <Button variant="ghost" onClick={onOpenPlans}>
                {t.workspace.plansHistoryTitle}
            </Button>
        </div>
    );
}

function ChatMessagesSection({
    props,
    chat,
    focusWithPlan,
}: {
    props: ChatWorkspacePanelProps;
    chat: WorkspaceChat;
    focusWithPlan: (mode: "plan" | "build", id: string | null) => void;
}) {
    if (chat.messages.isError) return <QueryError retry={() => void chat.messages.refetch()} />;
    return (
        <MessageList
            key={chat.selected?.id}
            messages={chat.displayed}
            loadingInitial={chat.messages.isPending}
            hasEarlier={chat.messages.hasNextPage}
            loadingEarlier={chat.messages.isFetchingNextPage}
            loadEarlier={() => chat.messages.fetchNextPage()}
            actions={{
                onRevisePlan: (id) => focusWithPlan("plan", id),
                onStartBuildFromPlan: (id) => focusWithPlan("build", id),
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
        inputRef,
        focusWithPlan,
    };
}

export function ChatWorkspacePanel(props: ChatWorkspacePanelProps) {
    const { t } = useI18n();
    const ui = usePanelFocus();
    const chat = useWorkspaceChat(props, ui.composerMode);
    const selectConversation = (id: string) => {
        chat.select(id);
        ui.setPlanArtifactRef(null);
    };
    return (
        <section
            className="flex h-full min-h-0 flex-1 flex-col gap-2 border-r border-[var(--border-default)] p-3"
            aria-label={t.workspace.conversationTitle}
        >
            <ChatHeaderBar
                props={props}
                chat={chat}
                onSelectConversation={selectConversation}
                onOpenPlans={() => ui.setPlansOpen(true)}
            />
            <ChatProgress props={props} chat={chat} revise={(id) => ui.focusWithPlan("plan", id)} />
            <ChatMessagesSection props={props} chat={chat} focusWithPlan={ui.focusWithPlan} />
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
                blocked={chat.blocked}
            />
            <PlanHistoryModal
                projectId={props.projectId}
                open={ui.plansOpen}
                onClose={() => ui.setPlansOpen(false)}
                onRevise={(id) => ui.focusWithPlan("plan", id)}
                onStartBuild={(id) => ui.focusWithPlan("build", id)}
            />
        </section>
    );
}
