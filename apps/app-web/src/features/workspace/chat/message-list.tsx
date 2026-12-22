import { useLayoutEffect, useRef, useState } from "react";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import type { DisplayMessage } from "./chat-data.js";
import {
    DeliveryResultCard,
    ErrorNoticeCard,
    InstructionFollowupCard,
    MessageAttachmentList,
    PlanMessageCard,
    type MessageCardActions,
} from "./message-cards.js";

function formatTimestamp(iso: string): string {
    const parsed = Date.parse(iso);
    if (Number.isNaN(parsed)) return "";
    return new Date(parsed).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function MessageHeader({ message }: { message: DisplayMessage }) {
    const { t } = useI18n();
    const roleLabel =
        message.role === "user"
            ? t.workspace.roleUser
            : message.role === "system"
              ? t.workspace.roleSystem
              : t.workspace.roleAssistant;
    const planRef =
        typeof message.metadata.approvedPlanArtifactId === "string"
            ? message.metadata.approvedPlanArtifactId
            : null;
    const time = formatTimestamp(message.createdAt);
    return (
        <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
            <span className="flex items-center gap-1.5 font-medium">
                <span>{roleLabel}</span>
                {planRef ? <Badge tone="accent">{t.workspace.planRefAttached}</Badge> : null}
            </span>
            {time ? <time dateTime={message.createdAt}>{time}</time> : null}
        </div>
    );
}

function StructuredCard({
    message,
    actions,
}: {
    message: DisplayMessage;
    actions: MessageCardActions;
}) {
    if (message.type === "plan_card")
        return <PlanMessageCard message={message} actions={actions} />;
    if (message.type === "delivery_result")
        return <DeliveryResultCard message={message} actions={actions} />;
    if (message.type === "instruction_followup")
        return <InstructionFollowupCard message={message} />;
    return <ErrorNoticeCard message={message} />;
}

function MessageItem({
    message,
    actions,
}: {
    message: DisplayMessage;
    actions: MessageCardActions;
}) {
    const { t } = useI18n();
    if (message.type !== "chat") {
        return (
            <div>
                <MessageHeader message={message} />
                <StructuredCard message={message} actions={actions} />
            </div>
        );
    }
    const bg = message.role === "user" ? "bg-[var(--bg-subtle)]" : "bg-[var(--bg-surface)]";
    return (
        <article className={`rounded-lg p-3 text-sm ${bg}`}>
            <MessageHeader message={message} />
            <p className="whitespace-pre-wrap break-words">{message.content}</p>
            {message.streaming ? (
                <span className="mt-1 block text-xs text-[var(--text-muted)]">
                    {t.workspace.messageStreaming}
                </span>
            ) : null}
            <MessageAttachmentList assets={message.assets} />
        </article>
    );
}

function useAutoScroll(messages: DisplayMessage[], loadingEarlier: boolean) {
    const viewport = useRef<HTMLDivElement>(null);
    const previous = useRef<{ height: number; top: number } | null>(null);
    const [follow, setFollow] = useState(true);
    useLayoutEffect(() => {
        const element = viewport.current;
        if (!element) return;
        if (previous.current && !loadingEarlier) {
            element.scrollTop =
                previous.current.top + element.scrollHeight - previous.current.height;
            previous.current = null;
        } else if (follow && !previous.current) {
            element.scrollTop = element.scrollHeight;
        }
    }, [follow, messages, loadingEarlier]);
    const preserveBeforeLoad = () => {
        const element = viewport.current;
        if (element) previous.current = { height: element.scrollHeight, top: element.scrollTop };
        setFollow(false);
    };
    return { viewport, follow, setFollow, preserveBeforeLoad };
}

function EmptyOrLoading({ loading, empty }: { loading?: boolean; empty: boolean }) {
    const { t } = useI18n();
    if (!empty) return null;
    return (
        <p role={loading ? "status" : undefined} className="p-3 text-xs text-[var(--text-muted)]">
            {loading ? t.common.loading : t.workspace.emptyMessagesHint}
        </p>
    );
}

export function MessageList(props: {
    messages: DisplayMessage[];
    loadingInitial?: boolean;
    hasEarlier: boolean;
    loadingEarlier: boolean;
    loadEarlier: () => Promise<unknown>;
    actions?: MessageCardActions;
}) {
    const {
        messages,
        loadingInitial,
        hasEarlier,
        loadingEarlier,
        loadEarlier,
        actions = {},
    } = props;
    const { t } = useI18n();
    const scroll = useAutoScroll(messages, loadingEarlier);
    const showEarlier = () => {
        scroll.preserveBeforeLoad();
        void loadEarlier();
    };
    return (
        <div className="flex min-h-0 flex-1 flex-col">
            <div
                ref={scroll.viewport}
                className="min-h-0 flex-1 space-y-3 overflow-auto"
                onScroll={(event) => {
                    const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
                    scroll.setFollow(scrollHeight - scrollTop - clientHeight < 40);
                }}
            >
                {hasEarlier ? (
                    <Button variant="ghost" disabled={loadingEarlier} onClick={showEarlier}>
                        {loadingEarlier ? t.common.loading : t.workspace.loadEarlierMessages}
                    </Button>
                ) : null}
                <EmptyOrLoading loading={loadingInitial} empty={messages.length === 0} />
                {messages.map((message) => (
                    <MessageItem key={message.id} message={message} actions={actions} />
                ))}
            </div>
            {!scroll.follow ? (
                <Button variant="ghost" onClick={() => scroll.setFollow(true)}>
                    {t.workspace.backToBottom}
                </Button>
            ) : null}
        </div>
    );
}
