import { useEffect, useState } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
    artifactDetailDtoSchema,
    artifactSummaryDtoSchema,
    conversationDtoSchema,
    messageWithAssetsDtoSchema,
    operationDetailResponseSchema,
    operationStepsResponseSchema,
    type MessageWithAssetsDto,
    type OperationDetailResponse,
    type SseEvent,
} from "@app-builder/contracts";
import {
    apiRequest,
    subscribeProjectEvents,
    type SseConnectionState,
} from "../../../lib/api-client.js";
import { queryKeys } from "../../../lib/query-keys.js";
import {
    createChatStreamState,
    isMediaStatusProgression,
    reduceSseEvent,
    type ChatMessage,
    type ChatStreamState,
} from "../../../lib/sse-reducer.js";

const DELTA_THROTTLE_MS = 75;

export function projectChatPath(projectId: string): string {
    return `/api/v1/projects/${encodeURIComponent(projectId)}`;
}

export function useConversations(projectId: string) {
    return useQuery({
        queryKey: queryKeys.conversations(projectId),
        queryFn: async ({ signal }) =>
            (
                await apiRequest(`${projectChatPath(projectId)}/conversations`, {
                    schema: conversationDtoSchema.array(),
                    signal,
                })
            ).data,
    });
}

export function useMessages(projectId: string, conversationId: string) {
    return useInfiniteQuery({
        queryKey: queryKeys.messages(projectId, conversationId),
        enabled: Boolean(conversationId),
        initialPageParam: null as string | null,
        queryFn: ({ signal, pageParam }) => {
            const query = pageParam ? `?cursor=${encodeURIComponent(pageParam)}` : "";
            return apiRequest(
                `${projectChatPath(projectId)}/conversations/${encodeURIComponent(conversationId)}/messages${query}`,
                { schema: messageWithAssetsDtoSchema.array(), signal },
            );
        },
        getNextPageParam: (lastPage) => lastPage.meta?.nextCursor ?? undefined,
    });
}

export function useOperation(projectId: string, operationId: string) {
    return useQuery<OperationDetailResponse>({
        queryKey: queryKeys.operation(projectId, operationId),
        enabled: Boolean(operationId),
        refetchInterval: (query) => {
            const status = query.state.data?.status;
            return status && !["succeeded", "failed", "cancelled"].includes(status) ? 5000 : false;
        },
        queryFn: async ({ signal }) =>
            (
                await apiRequest(
                    `${projectChatPath(projectId)}/operations/${encodeURIComponent(operationId)}`,
                    { schema: operationDetailResponseSchema, signal },
                )
            ).data,
    });
}

export function useOperationSteps(
    projectId: string,
    operationId: string,
    open: boolean,
    role?: string,
    active = false,
) {
    const query = role ? `?role=${encodeURIComponent(role)}` : "";
    return useQuery({
        queryKey: [...queryKeys.operationSteps(projectId, operationId), role ?? "all"],
        enabled: Boolean(operationId) && open,
        refetchInterval: open && active ? 2500 : false,
        queryFn: async ({ signal }) =>
            (
                await apiRequest(
                    `${projectChatPath(projectId)}/operations/${encodeURIComponent(operationId)}/steps${query}`,
                    { schema: operationStepsResponseSchema, signal },
                )
            ).data,
    });
}

export function useProjectPlans(projectId: string, open: boolean) {
    return useQuery({
        queryKey: [...queryKeys.project(projectId), "plans"],
        enabled: Boolean(projectId) && open,
        queryFn: async ({ signal }) =>
            (
                await apiRequest(`${projectChatPath(projectId)}/plans`, {
                    schema: artifactSummaryDtoSchema.array(),
                    signal,
                })
            ).data,
    });
}

export function useArtifactDetail(projectId: string, artifactId: string | null) {
    return useQuery({
        queryKey: [...queryKeys.project(projectId), "artifact", artifactId],
        enabled: Boolean(projectId && artifactId),
        queryFn: async ({ signal }) =>
            (
                await apiRequest(
                    `${projectChatPath(projectId)}/artifacts/${encodeURIComponent(artifactId!)}`,
                    { schema: artifactDetailDtoSchema, signal },
                )
            ).data,
    });
}

function shouldRefresh(event: SseEvent): boolean {
    return (
        /^(operation|interaction|execution|instruction|version)\./.test(event.type) ||
        event.type === "message.completed" ||
        event.type === "media_job.updated"
    );
}

function applyStepTimers(
    prev: Record<string, number>,
    event: SseEvent,
    now: number,
): Record<string, number> {
    if (event.type === "step.started") {
        return { ...prev, [event.stepId]: now };
    }
    if (event.type === "step.completed" && event.stepId in prev) {
        const next = { ...prev };
        delete next[event.stepId];
        return next;
    }
    return prev;
}

function createDeltaBatcher(onFlush: (batch: SseEvent[]) => void) {
    let queue: SseEvent[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        if (queue.length > 0) {
            const batch = queue;
            queue = [];
            onFlush(batch);
        }
    };
    const push = (event: SseEvent) => {
        queue.push(event);
        if (!timer) timer = setTimeout(flush, DELTA_THROTTLE_MS);
    };
    return { push, flush };
}

export function useChatStream(projectId: string, initialLastEventId?: string | null) {
    const client = useQueryClient();
    const [stream, setStream] = useState<ChatStreamState>(() => createChatStreamState(null));
    const [connection, setConnection] = useState<SseConnectionState>("connecting");
    const [stepStartedAt, setStepStartedAt] = useState<Record<string, number>>({});
    const [lastHeartbeatAt, setLastHeartbeatAt] = useState<number | null>(null);

    useEffect(() => {
        const batcher = createDeltaBatcher((batch) =>
            setStream((state) => batch.reduce(reduceSseEvent, state)),
        );
        const invalidate = () =>
            void client.invalidateQueries({ queryKey: queryKeys.project(projectId) });
        const unsubscribe = subscribeProjectEvents({
            projectId,
            initialLastEventId: initialLastEventId ?? undefined,
            onStateChange: setConnection,
            onSnapshotRequired: () => {
                batcher.flush();
                setStream(createChatStreamState(null));
                setStepStartedAt({});
                invalidate();
            },
            onEvent: (event) => {
                const now = Date.now();
                setLastHeartbeatAt(now);
                if (event.type === "message.delta") return batcher.push(event);
                batcher.flush();
                setStream((state) => reduceSseEvent(state, event));
                setStepStartedAt((prev) => applyStepTimers(prev, event, now));
                if (shouldRefresh(event)) invalidate();
            },
        });
        return () => {
            batcher.flush();
            unsubscribe();
        };
    }, [client, projectId, initialLastEventId]);

    return { stream, connection, stepStartedAt, lastHeartbeatAt };
}

export type DisplayMessage = Pick<
    MessageWithAssetsDto,
    "id" | "sequence" | "role" | "type" | "status" | "content" | "metadata" | "createdAt" | "assets"
> & {
    operationId: string | null;
    streaming: boolean;
};

/** HTTP supplies persisted details; active deltas extend the same message without duplicating it. */
export function mergeMessages(
    pages: readonly MessageWithAssetsDto[],
    stream: readonly ChatMessage[],
    conversationId: string,
): DisplayMessage[] {
    const byId = new Map<string, DisplayMessage>(
        pages.map((message) => [message.id, { ...message, streaming: false }]),
    );
    const persistedClients = new Set(
        pages.map((message) => message.clientMessageId).filter(Boolean),
    );
    for (const message of stream) {
        if (message.conversationId !== conversationId) continue;
        const saved = byId.get(message.id);
        if (saved && saved.type === "video_card" && message.metadata) {
            if (isMediaStatusProgression(saved.metadata.status, message.metadata.status)) {
                byId.set(message.id, {
                    ...saved,
                    metadata: { ...saved.metadata, ...message.metadata },
                });
            }
            continue;
        }
        if (saved && (!message.streaming || message.content.length < saved.content.length))
            continue;
        if (!saved && message.type === "video_card" && !message.content) continue;
        if (!saved && message.clientMessageId && persistedClients.has(message.clientMessageId))
            continue;
        byId.set(message.id, {
            id: message.id,
            sequence: message.sequence,
            role: message.role,
            type: (saved?.type ?? message.type) as DisplayMessage["type"],
            status: (saved?.status ?? message.status) as DisplayMessage["status"],
            content: message.content,
            metadata: saved?.metadata ?? message.metadata ?? {},
            createdAt: saved?.createdAt ?? new Date().toISOString(),
            operationId: saved?.operationId ?? null,
            assets: saved?.assets ?? [],
            streaming: message.streaming,
        });
    }
    return [...byId.values()].sort((left, right) => left.sequence - right.sequence);
}
