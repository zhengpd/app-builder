import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { MarkdownContent } from "../../../components/ui/markdown-content.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import type { DisplayMessage } from "./chat-data.js";
import { StepDetails } from "./chat-operation.js";
import { DesignMessageCard, parseDesignCardMetadata } from "./design-message-card.js";
import { VideoMessageCard, parseVideoCardMetadata } from "./video-message-card.js";
import type { DesignCardMetadata, VideoCardMetadata } from "@app-builder/contracts";
import {
    DeliveryResultCard,
    ErrorNoticeCard,
    InstructionFollowupCard,
    MessageAttachmentList,
    PlanMessageCard,
    type MessageCardActions,
} from "./message-cards.js";

function formatTimestamp(iso: string, locale: string): string {
    const parsed = Date.parse(iso);
    if (Number.isNaN(parsed)) return "";
    return new Date(parsed).toLocaleTimeString(locale, {
        hour: "2-digit",
        minute: "2-digit",
        hour12: locale === "en-US",
    });
}

function MessageHeader({ message }: { message: DisplayMessage }) {
    const { t, locale } = useI18n();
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
    const designRef =
        typeof message.metadata.approvedDesignArtifactId === "string"
            ? message.metadata.approvedDesignArtifactId
            : null;
    const time = formatTimestamp(message.createdAt, locale);
    return (
        <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
            <span className="flex items-center gap-1.5 font-medium">
                <span>{roleLabel}</span>
                {planRef ? <Badge tone="accent">{t.workspace.planRefAttached}</Badge> : null}
                {designRef ? (
                    <Badge tone="accent">{t.workspace.designCardApprovedBadge}</Badge>
                ) : null}
            </span>
            {time ? <time dateTime={message.createdAt}>{time}</time> : null}
        </div>
    );
}

function findLatestPlanMessageId(messages: readonly DisplayMessage[]): string | null {
    let latestId: string | null = null;
    let maxRevision = -Infinity;
    for (const msg of messages) {
        if (msg.type !== "plan_card") continue;
        const rev =
            typeof msg.metadata.revision === "number" && Number.isFinite(msg.metadata.revision)
                ? msg.metadata.revision
                : null;
        if (rev === null || rev >= maxRevision) {
            if (rev !== null) maxRevision = rev;
            latestId = msg.id;
        }
    }
    return latestId;
}

function collectDesignRevisions(messages: readonly DisplayMessage[]): {
    latestId: string | null;
    revisions: DesignCardMetadata[];
} {
    const revisions: DesignCardMetadata[] = [];
    let latestId: string | null = null;
    let maxRevision = -Infinity;
    for (const msg of messages) {
        const parsed = parseDesignCardMetadata(msg);
        if (!parsed) continue;
        revisions.push(parsed);
        if (parsed.revision >= maxRevision) {
            maxRevision = parsed.revision;
            latestId = msg.id;
        }
    }
    revisions.sort((a, b) => a.revision - b.revision);
    return { latestId, revisions };
}

function collectVideoRevisions(
    messages: readonly DisplayMessage[],
): Map<string, VideoCardMetadata[]> {
    const map = new Map<string, VideoCardMetadata[]>();
    for (const msg of messages) {
        const parsed = parseVideoCardMetadata(msg);
        if (!parsed) continue;
        const list = map.get(parsed.logicalKey) ?? [];
        list.push(parsed);
        map.set(parsed.logicalKey, list);
    }
    for (const list of map.values()) {
        list.sort((a, b) => a.revision - b.revision);
    }
    return map;
}

function StructuredCard({
    message,
    actions,
    superseded,
    designRevisions,
    videoRevisions,
    footer,
}: {
    message: DisplayMessage;
    actions: MessageCardActions;
    superseded: boolean;
    designRevisions?: readonly DesignCardMetadata[];
    videoRevisions?: readonly VideoCardMetadata[];
    footer?: ReactNode;
}) {
    if (message.type === "plan_card")
        return <PlanMessageCard message={message} actions={actions} superseded={superseded} />;
    if (message.type === "design_card")
        return (
            <DesignMessageCard
                message={message}
                actions={actions}
                superseded={superseded}
                revisions={designRevisions}
            />
        );
    if (message.type === "video_card")
        return <VideoMessageCard message={message} actions={actions} revisions={videoRevisions} />;
    if (message.type === "delivery_result")
        return <DeliveryResultCard message={message} actions={actions} footer={footer} />;
    if (message.type === "instruction_followup")
        return <InstructionFollowupCard message={message} />;
    return <ErrorNoticeCard message={message} footer={footer} />;
}

function StructuredMessageBlock(props: {
    message: DisplayMessage;
    actions: MessageCardActions;
    superseded: boolean;
    designRevisions?: readonly DesignCardMetadata[];
    videoRevisions?: readonly VideoCardMetadata[];
    projectId?: string;
    footerOperationId?: string | null;
}) {
    const {
        message,
        actions,
        superseded,
        designRevisions,
        videoRevisions,
        projectId,
        footerOperationId,
    } = props;
    const showHistorySteps = Boolean(
        projectId &&
        message.operationId &&
        message.operationId !== footerOperationId &&
        (message.type === "error_notice" || message.type === "delivery_result"),
    );
    const stepsFooter = showHistorySteps ? (
        <StepDetails
            projectId={projectId!}
            operationId={message.operationId!}
            active={false}
            embedded
        />
    ) : null;
    return (
        <div>
            <MessageHeader message={message} />
            <StructuredCard
                message={message}
                actions={actions}
                superseded={superseded}
                designRevisions={designRevisions}
                videoRevisions={videoRevisions}
                footer={stepsFooter}
            />
        </div>
    );
}

function MessageItem(props: {
    message: DisplayMessage;
    actions: MessageCardActions;
    superseded: boolean;
    designRevisions?: readonly DesignCardMetadata[];
    videoRevisions?: readonly VideoCardMetadata[];
    projectId?: string;
    footerOperationId?: string | null;
}) {
    const { message } = props;
    const { t } = useI18n();
    if (message.type !== "chat") return <StructuredMessageBlock {...props} />;
    const bg =
        message.role === "user"
            ? "bg-[var(--bg-subtle)]/90 border border-[var(--border-default)]/60"
            : "bg-[var(--bg-surface)]";
    return (
        <article className={`rounded-xl px-3 py-2.5 text-[13px] leading-relaxed ${bg}`}>
            <MessageHeader message={message} />
            {message.role === "user" ? (
                <p className="whitespace-pre-wrap break-words">{message.content}</p>
            ) : (
                <MarkdownContent content={message.content} />
            )}
            {message.streaming ? (
                <span className="mt-1 block text-xs text-[var(--text-muted)]">
                    {t.workspace.messageStreaming}
                </span>
            ) : null}
            <MessageAttachmentList assets={message.assets} />
        </article>
    );
}

function useAutoScroll(messages: DisplayMessage[], loadingEarlier: boolean, footerKey?: string) {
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
    }, [follow, messages, loadingEarlier, footerKey]);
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

interface MessageListProps {
    projectId?: string;
    footerOperationId?: string | null;
    messages: DisplayMessage[];
    loadingInitial?: boolean;
    hasEarlier: boolean;
    loadingEarlier: boolean;
    loadEarlier: () => Promise<unknown>;
    actions?: MessageCardActions;
    footer?: ReactNode;
    footerKey?: string;
}

function EarlierButton({ loading, onClick }: { loading: boolean; onClick: () => void }) {
    const { t } = useI18n();
    return (
        <div className="flex justify-center">
            <Button variant="ghost" size="xs" disabled={loading} onClick={onClick}>
                {loading ? t.common.loading : t.workspace.loadEarlierMessages}
            </Button>
        </div>
    );
}

function BackToBottomButton({ onClick }: { onClick: () => void }) {
    const { t } = useI18n();
    return (
        <div className="flex justify-center pt-1.5">
            <Button
                variant="secondary"
                size="xs"
                className="rounded-full px-3 shadow-xs"
                onClick={onClick}
            >
                {t.workspace.backToBottom}
            </Button>
        </div>
    );
}

export function MessageList(props: MessageListProps) {
    const { messages, loadingInitial, hasEarlier, loadingEarlier, loadEarlier } = props;
    const actions = props.actions ?? {};
    const scroll = useAutoScroll(messages, loadingEarlier, props.footerKey);
    const latestPlanId = findLatestPlanMessageId(messages);
    const { latestId: latestDesignId, revisions: designRevisions } =
        collectDesignRevisions(messages);
    const videoRevisionMap = collectVideoRevisions(messages);
    const showEarlier = () => {
        scroll.preserveBeforeLoad();
        void loadEarlier();
    };
    return (
        <div className="flex min-h-0 flex-1 flex-col">
            <div
                ref={scroll.viewport}
                className="min-h-0 flex-1 space-y-3 overflow-auto pr-0.5"
                onScroll={(event) => {
                    const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
                    scroll.setFollow(scrollHeight - scrollTop - clientHeight < 40);
                }}
            >
                {hasEarlier ? (
                    <EarlierButton loading={loadingEarlier} onClick={showEarlier} />
                ) : null}
                <EmptyOrLoading
                    loading={loadingInitial}
                    empty={messages.length === 0 && !props.footer}
                />
                {messages.map((message) => {
                    const parsedVideo = parseVideoCardMetadata(message);
                    return (
                        <MessageItem
                            key={message.id}
                            message={message}
                            actions={actions}
                            projectId={props.projectId}
                            footerOperationId={props.footerOperationId}
                            designRevisions={designRevisions}
                            videoRevisions={
                                parsedVideo
                                    ? videoRevisionMap.get(parsedVideo.logicalKey)
                                    : undefined
                            }
                            superseded={
                                (message.type === "plan_card" &&
                                    latestPlanId !== null &&
                                    message.id !== latestPlanId) ||
                                (message.type === "design_card" &&
                                    latestDesignId !== null &&
                                    message.id !== latestDesignId)
                            }
                        />
                    );
                })}
                {props.footer}
            </div>
            {!scroll.follow ? <BackToBottomButton onClick={() => scroll.setFollow(true)} /> : null}
        </div>
    );
}
