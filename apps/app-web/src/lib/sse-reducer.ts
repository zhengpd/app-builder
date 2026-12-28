import type {
    InteractionKind,
    InteractionStatus,
    OperationPhase,
    OperationStatus,
    SseEvent,
} from "@app-builder/contracts";

export interface ChatMessage {
    id: string;
    conversationId: string;
    sequence: number;
    role: "user" | "assistant" | "system";
    type: string;
    status: string;
    content: string;
    clientMessageId: string | null;
    metadata?: Record<string, unknown>;
    streaming: boolean;
}

export interface ChatStep {
    id: string;
    taskId: string;
    role: string;
    title: string;
    status: "running" | "succeeded" | "failed" | "cancelled";
    summary: string | null;
    durationMs: number | null;
}

export interface ChatInteraction {
    id: string;
    operationId: string;
    kind: InteractionKind;
    blockingScope: "operation" | "task";
    status: InteractionStatus;
    promptPayload: Record<string, unknown>;
    expiresAt: string | null;
}

export interface ChatStreamState {
    conversationId: string | null;
    operationId: string | null;
    operationStatus: OperationStatus | null;
    operationPhase: OperationPhase | null;
    messages: ChatMessage[];
    steps: ChatStep[];
    interactions: ChatInteraction[];
    currentVersionNumber: number | null;
    previewStale: boolean;
    previewStatus: string | null;
    shareActive: boolean | null;
    snapshotRequired: boolean;
    lastEventCursor: string | null;
}

export function createChatStreamState(conversationId: string | null): ChatStreamState {
    return {
        conversationId,
        operationId: null,
        operationStatus: null,
        operationPhase: null,
        messages: [],
        steps: [],
        interactions: [],
        currentVersionNumber: null,
        previewStale: false,
        previewStatus: null,
        shareActive: null,
        snapshotRequired: false,
        lastEventCursor: null,
    };
}

function upsertMessage(messages: readonly ChatMessage[], incoming: ChatMessage): ChatMessage[] {
    const byId = messages.findIndex((m) => m.id === incoming.id);
    const byClient =
        incoming.clientMessageId !== null
            ? messages.findIndex(
                  (m) =>
                      m.clientMessageId !== null && m.clientMessageId === incoming.clientMessageId,
              )
            : -1;
    const idx = byId >= 0 ? byId : byClient;
    if (idx >= 0) {
        const next = [...messages];
        next[idx] = { ...incoming, id: messages[idx]!.id };
        return next;
    }
    return [...messages, incoming].sort((a, b) => a.sequence - b.sequence);
}

function reduceMessageEvent(
    state: ChatStreamState,
    event: Extract<SseEvent, { type: "message.created" | "message.delta" | "message.completed" }>,
): ChatStreamState {
    if (state.conversationId && event.conversationId !== state.conversationId) {
        return state;
    }
    if (event.type === "message.delta") {
        const messages = state.messages.map((m) =>
            m.id === event.messageId
                ? { ...m, content: m.content + event.deltaText, streaming: true }
                : m,
        );
        return { ...state, messages };
    }
    const incoming: ChatMessage = {
        id: event.messageId,
        conversationId: event.conversationId,
        sequence: event.sequence,
        role: event.role,
        type: event.messageType,
        status: event.status,
        content: event.content,
        clientMessageId: event.clientMessageId ?? null,
        ...(event.type === "message.completed" && event.metadata
            ? { metadata: event.metadata }
            : {}),
        streaming: false,
    };
    return { ...state, messages: upsertMessage(state.messages, incoming) };
}

function reduceOperationEvent(
    state: ChatStreamState,
    event: Extract<
        SseEvent,
        {
            type: "operation.status_changed" | "operation.phase_changed" | "execution.interrupted";
        }
    >,
): ChatStreamState {
    if (state.operationId && event.operationId !== state.operationId) {
        return state;
    }
    if (event.type === "operation.status_changed") {
        return {
            ...state,
            operationId: event.operationId,
            operationStatus: event.status,
            operationPhase: event.phase ?? state.operationPhase,
        };
    }
    if (event.type === "operation.phase_changed") {
        return { ...state, operationId: event.operationId, operationPhase: event.phase };
    }
    return { ...state, operationStatus: "paused" };
}

function reduceStepEvent(
    state: ChatStreamState,
    event: Extract<SseEvent, { type: "step.started" | "step.completed" }>,
): ChatStreamState {
    if (state.operationId && event.operationId !== state.operationId) {
        return state;
    }
    if (event.type === "step.started") {
        if (state.steps.some((s) => s.id === event.stepId)) {
            return state;
        }
        const step: ChatStep = {
            id: event.stepId,
            taskId: event.taskId,
            role: event.role,
            title: event.title,
            status: "running",
            summary: null,
            durationMs: null,
        };
        return { ...state, steps: [...state.steps, step] };
    }
    const steps = state.steps.map((s) =>
        s.id === event.stepId
            ? {
                  ...s,
                  status: event.status,
                  summary: event.summary ?? s.summary,
                  durationMs: event.durationMs ?? s.durationMs,
              }
            : s,
    );
    return { ...state, steps };
}

function reduceInteractionEvent(
    state: ChatStreamState,
    event: Extract<
        SseEvent,
        {
            type:
                | "interaction.requested"
                | "interaction.resolved"
                | "interaction.expired"
                | "interaction.superseded";
        }
    >,
): ChatStreamState {
    if (event.type === "interaction.requested") {
        const incoming: ChatInteraction = {
            id: event.interactionId,
            operationId: event.operationId,
            kind: event.kind,
            blockingScope: event.blockingScope,
            status: event.status,
            promptPayload: event.promptPayload,
            expiresAt: event.expiresAt ?? null,
        };
        const rest = state.interactions.filter((i) => i.id !== incoming.id);
        return { ...state, interactions: [...rest, incoming] };
    }
    const interactions = state.interactions.map((i) =>
        i.id === event.interactionId ? { ...i, status: event.status } : i,
    );
    return { ...state, interactions };
}

/** Pure SSE reducer: dedups by id/clientMessageId, ignores stale-operation events. */
export function reduceSseEvent(state: ChatStreamState, event: SseEvent): ChatStreamState {
    const next = applyEvent(state, event);
    return event.eventCursor ? { ...next, lastEventCursor: event.eventCursor } : next;
}

const MEDIA_STATUS_RANK: Readonly<Record<string, number>> = {
    queued: 1,
    submitting: 2,
    generating: 3,
    downloading: 4,
    cancelling: 5,
    ready: 6,
    failed: 6,
    cancelled: 6,
};

export function isMediaStatusProgression(currentStatus: unknown, incomingStatus: unknown): boolean {
    if (typeof incomingStatus !== "string") return false;
    if (typeof currentStatus !== "string") return true;
    const cur = MEDIA_STATUS_RANK[currentStatus] ?? 0;
    const next = MEDIA_STATUS_RANK[incomingStatus] ?? 0;
    if (cur >= 6 && next < 6) return false;
    return next >= cur;
}

function reduceMediaJobEvent(
    state: ChatStreamState,
    event: Extract<SseEvent, { type: "media_job.updated" }>,
): ChatStreamState {
    if (state.conversationId && event.conversationId !== state.conversationId) {
        return state;
    }
    const patch: Record<string, unknown> = {
        videoJobId: event.jobId,
        status: event.status,
        revision: event.revision,
        assetId: event.assetId ?? null,
        posterAssetId: event.posterAssetId ?? null,
        sizeBytes: event.sizeBytes ?? null,
        softSizeWarning: event.softSizeWarning ?? false,
        errorCode: event.errorCode ?? null,
        errorMessage: event.errorMessage ?? null,
    };
    const existing = state.messages.find((m) => m.id === event.messageId);
    if (existing) {
        if (!isMediaStatusProgression(existing.metadata?.status, event.status)) {
            return state;
        }
        return {
            ...state,
            messages: state.messages.map((m) =>
                m.id === event.messageId ? { ...m, metadata: { ...m.metadata, ...patch } } : m,
            ),
        };
    }
    const synthetic: ChatMessage = {
        id: event.messageId,
        conversationId: event.conversationId,
        sequence: Number.MAX_SAFE_INTEGER,
        role: "assistant",
        type: "video_card",
        status: "completed",
        content: "",
        clientMessageId: null,
        metadata: patch,
        streaming: false,
    };
    return { ...state, messages: [...state.messages, synthetic] };
}

function applyEvent(state: ChatStreamState, event: SseEvent): ChatStreamState {
    switch (event.type) {
        case "message.created":
        case "message.delta":
        case "message.completed":
            return reduceMessageEvent(state, event);
        case "media_job.updated":
            return reduceMediaJobEvent(state, event);
        case "operation.status_changed":
        case "operation.phase_changed":
        case "execution.interrupted":
            return reduceOperationEvent(state, event);
        case "step.started":
        case "step.completed":
            return reduceStepEvent(state, event);
        case "interaction.requested":
        case "interaction.resolved":
        case "interaction.expired":
        case "interaction.superseded":
            return reduceInteractionEvent(state, event);
        case "version.committed":
            return {
                ...state,
                currentVersionNumber: event.versionNumber,
                previewStale: true,
            };
        case "preview.status_changed":
            return { ...state, previewStatus: event.status };
        case "share.updated":
            return { ...state, shareActive: event.active };
        case "stream.snapshot_required":
            return { ...state, snapshotRequired: true };
        default:
            return state;
    }
}
