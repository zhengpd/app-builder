import { describe, expect, it } from "vite-plus/test";
import type { SseEvent } from "@app-builder/contracts";
import { createChatStreamState, reduceSseEvent, type ChatStreamState } from "./sse-reducer.js";

const ts = "2026-12-22T09:00:00.000Z";

function msgCreated(overrides: Partial<Record<string, unknown>> = {}): SseEvent {
    return {
        protocolVersion: 1,
        type: "message.created",
        timestamp: ts,
        conversationId: "conv_1",
        messageId: "msg_1",
        clientMessageId: "cli-1",
        role: "user",
        messageType: "chat",
        sequence: 1,
        content: "hello",
        status: "completed",
        ...overrides,
    } as SseEvent;
}

function applyAll(state: ChatStreamState, events: SseEvent[]): ChatStreamState {
    return events.reduce((acc, ev) => reduceSseEvent(acc, ev), state);
}

describe("sse-reducer", () => {
    it("dedups messages by clientMessageId and keeps sequence order", () => {
        const state = applyAll(createChatStreamState("conv_1"), [
            msgCreated({ messageId: "msg_local", sequence: 1 }),
            msgCreated({ messageId: "msg_server", sequence: 1 }),
            msgCreated({
                messageId: "msg_2",
                clientMessageId: null,
                role: "assistant",
                sequence: 2,
                content: "hi",
            }),
        ]);
        expect(state.messages).toHaveLength(2);
        expect(state.messages[0]!.id).toBe("msg_local");
        expect(state.messages[1]!.sequence).toBe(2);
    });

    it("accumulates deltas then lets message.completed be authoritative", () => {
        const base = applyAll(createChatStreamState("conv_1"), [
            msgCreated({ messageId: "msg_a", role: "assistant", status: "streaming" }),
        ]);
        const streamed = applyAll(base, [
            {
                protocolVersion: 1,
                type: "message.delta",
                timestamp: ts,
                conversationId: "conv_1",
                messageId: "msg_a",
                deltaText: "part1",
            } as SseEvent,
            {
                protocolVersion: 1,
                type: "message.delta",
                timestamp: ts,
                conversationId: "conv_1",
                messageId: "msg_a",
                deltaText: "part2",
            } as SseEvent,
        ]);
        expect(streamed.messages[0]!.content).toBe("hellopart1part2");
        expect(streamed.messages[0]!.streaming).toBe(true);
        const done = reduceSseEvent(streamed, {
            protocolVersion: 1,
            type: "message.completed",
            timestamp: ts,
            conversationId: "conv_1",
            messageId: "msg_a",
            clientMessageId: "cli-1",
            role: "assistant",
            messageType: "chat",
            sequence: 1,
            content: "final text",
            status: "completed",
        } as SseEvent);
        expect(done.messages[0]!.content).toBe("final text");
        expect(done.messages[0]!.streaming).toBe(false);
    });

    it("ignores events from a stale operation and other conversations", () => {
        const base = reduceSseEvent(createChatStreamState("conv_1"), {
            protocolVersion: 1,
            type: "operation.status_changed",
            timestamp: ts,
            operationId: "op_new",
            kind: "build",
            status: "running",
            phase: "implementing",
        } as SseEvent);
        const next = applyAll(base, [
            {
                protocolVersion: 1,
                type: "operation.phase_changed",
                timestamp: ts,
                operationId: "op_old",
                phase: "verifying",
            } as SseEvent,
            msgCreated({ conversationId: "conv_other", messageId: "msg_x", sequence: 5 }),
        ]);
        expect(next.operationPhase).toBe("implementing");
        expect(next.messages).toHaveLength(0);
    });

    it("tracks step lifecycle and interaction resolution", () => {
        const state = applyAll(createChatStreamState(null), [
            {
                protocolVersion: 1,
                type: "step.started",
                timestamp: ts,
                operationId: "op_1",
                taskId: "task_1",
                role: "engineer",
                stepId: "step_1",
                title: "Write file",
            } as SseEvent,
            {
                protocolVersion: 1,
                type: "step.completed",
                timestamp: ts,
                operationId: "op_1",
                taskId: "task_1",
                role: "engineer",
                stepId: "step_1",
                status: "succeeded",
                durationMs: 120,
            } as SseEvent,
            {
                protocolVersion: 1,
                type: "interaction.requested",
                timestamp: ts,
                operationId: "op_1",
                interactionId: "int_1",
                kind: "plan_approval",
                blockingScope: "operation",
                status: "pending",
                promptPayload: { q: "approve?" },
            } as SseEvent,
            {
                protocolVersion: 1,
                type: "interaction.resolved",
                timestamp: ts,
                operationId: "op_1",
                interactionId: "int_1",
                status: "answered",
            } as SseEvent,
        ]);
        expect(state.steps[0]!.status).toBe("succeeded");
        expect(state.steps[0]!.durationMs).toBe(120);
        expect(state.interactions[0]!.status).toBe("answered");
    });

    it("marks preview stale on version commit and flags snapshot_required", () => {
        const state = applyAll(createChatStreamState(null), [
            {
                protocolVersion: 1,
                type: "version.committed",
                timestamp: ts,
                versionId: "ver_3",
                versionNumber: 3,
                runtimeGeneration: 2,
                eventCursor: "op_1:9",
            } as SseEvent,
            {
                protocolVersion: 1,
                type: "stream.snapshot_required",
                timestamp: ts,
                reason: "gap",
            } as SseEvent,
        ]);
        expect(state.currentVersionNumber).toBe(3);
        expect(state.previewStale).toBe(true);
        expect(state.snapshotRequired).toBe(true);
        expect(state.lastEventCursor).toBe("op_1:9");
    });
});

describe("message.completed metadata", () => {
    it("keeps budgetDiagnostic metadata on live SSE arrival before HTTP refetch", () => {
        const event = {
            protocolVersion: 1,
            type: "message.completed",
            timestamp: ts,
            conversationId: "conv_1",
            messageId: "err_1",
            role: "assistant",
            messageType: "error_notice",
            sequence: 5,
            content: "Run model cost limit cannot cover the next request.",
            status: "completed",
            metadata: {
                errorCode: "BUDGET_EXCEEDED",
                budgetDiagnostic: { reason: "RUN_COST_LIMIT" },
            },
        } as SseEvent;
        const state = reduceSseEvent(createChatStreamState("conv_1"), event);
        expect(state.messages[0]?.metadata).toMatchObject({
            budgetDiagnostic: { reason: "RUN_COST_LIMIT" },
        });
    });

    it("preserves design_card messageType and metadata from live SSE message.completed", () => {
        const event = {
            protocolVersion: 1,
            type: "message.completed",
            timestamp: ts,
            conversationId: "conv_1",
            messageId: "design_msg_1",
            role: "assistant",
            messageType: "design_card",
            sequence: 2,
            content: "Light minimal kanban design",
            status: "completed",
            metadata: {
                designArtifactId: "art_design_1",
                revision: 1,
                assetId: "asset_1",
                baseVersionId: null,
                summary: "Light minimal kanban design",
                designTokensPreview: { primary: "#2563EB" },
                promptDigest: "abcd1234",
            },
        } as SseEvent;
        const state = reduceSseEvent(createChatStreamState("conv_1"), event);
        expect(state.messages[0]?.type).toBe("design_card");
        expect(state.messages[0]?.metadata).toMatchObject({
            designArtifactId: "art_design_1",
            assetId: "asset_1",
            revision: 1,
        });
    });

    it("updates video_card metadata on live SSE media_job.updated", () => {
        const initial = createChatStreamState("conv_1");
        const event = {
            protocolVersion: 1,
            type: "media_job.updated",
            timestamp: ts,
            jobId: "job_1",
            conversationId: "conv_1",
            messageId: "vid_msg_1",
            status: "ready",
            revision: 1,
            assetId: "ast_vid_1",
            posterAssetId: "ast_poster_1",
            sizeBytes: 123456,
            softSizeWarning: false,
        } as SseEvent;
        const state = reduceSseEvent(initial, event);
        expect(state.messages[0]?.id).toBe("vid_msg_1");
        expect(state.messages[0]?.type).toBe("video_card");
        expect(state.messages[0]?.metadata).toMatchObject({
            videoJobId: "job_1",
            status: "ready",
            assetId: "ast_vid_1",
            sizeBytes: 123456,
        });

        // Stale out-of-order generating event must NOT downgrade ready state
        const staleEvent = {
            protocolVersion: 1,
            type: "media_job.updated",
            timestamp: ts,
            jobId: "job_1",
            conversationId: "conv_1",
            messageId: "vid_msg_1",
            status: "generating",
            revision: 1,
            assetId: null,
        } as SseEvent;
        const afterStale = reduceSseEvent(state, staleEvent);
        expect(afterStale.messages[0]?.metadata).toMatchObject({
            status: "ready",
            assetId: "ast_vid_1",
        });
    });
});
