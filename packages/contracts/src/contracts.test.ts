import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import {
    allErrorCodes,
    apiErrorEnvelopeSchema,
    appendInstructionRequestSchema,
    createErrorEnvelope,
    createMessageRequestSchema,
    createSuccessEnvelopeSchema,
    designCardMetadataSchema,
    formatEventCursor,
    healthLiveSchema,
    messageTypes,
    operationStatuses,
    parseEventCursor,
    sseEventSchema,
    submitProjectRequestSchema,
} from "./index.js";

describe("packages/contracts", () => {
    it("creates and validates a standard error envelope", () => {
        const envelope = createErrorEnvelope({
            code: "PROJECT_WRITE_LOCKED",
            message: "Another build or restore is active",
            traceId: "trace-123",
            retryable: true,
            retryAfterMs: 3000,
        });
        const parsed = apiErrorEnvelopeSchema.parse(envelope);
        expect(parsed.error.code).toBe("PROJECT_WRITE_LOCKED");
        expect(parsed.error.retryable).toBe(true);
    });

    it("validates success envelopes and live health payload", () => {
        const schema = createSuccessEnvelopeSchema(healthLiveSchema);
        const parsed = schema.parse({
            data: { status: "ok", service: "api", uptimeMs: 120 },
            meta: { eventCursor: null },
        });
        expect(parsed.data.service).toBe("api");
    });

    it("keeps operation lifecycle free of expired status and includes operation failure codes", () => {
        expect(operationStatuses).not.toContain("expired");
        expect(allErrorCodes).toContain("REPAIR_BUDGET_EXHAUSTED");
        expect(allErrorCodes).toContain("LOOP_DETECTED");
        expect(z.enum(allErrorCodes).parse("STREAM_INTERRUPTED")).toBe("STREAM_INTERRUPTED");
    });

    it("validates submit project and steer instruction defaults", () => {
        const submit = submitProjectRequestSchema.parse({ prompt: "Build a CRM" });
        expect(submit.mode).toBe("build");
        expect(submit.assets).toEqual([]);

        const instruction = appendInstructionRequestSchema.parse({
            content: "Switch to sidebar navigation",
            clientSubmitId: "sub-1",
        });
        expect(instruction.deliveryMode).toBe("steer");
        expect(instruction.resumeIfPaused).toBe(false);
    });

    it("validates SSE events and round-trips event cursors", () => {
        const cursor = formatEventCursor("op_abc123", 42n);
        expect(cursor).toBe("op_abc123:42");
        expect(parseEventCursor(cursor)).toEqual({ operationPublicId: "op_abc123", sequence: 42n });
        expect(parseEventCursor("invalid")).toBeNull();
        expect(parseEventCursor("op_abc:0")).toBeNull();

        const event = sseEventSchema.parse({
            type: "execution.interrupted",
            timestamp: new Date().toISOString(),
            operationId: "op_abc123",
            taskId: "task_1",
            role: "engineer",
            reason: "user_steer",
        });
        expect(event.type).toBe("execution.interrupted");
    });

    it("validates design card contract and mutually exclusive design artifact bindings", () => {
        expect(messageTypes).toContain("design_card");
        expect(allErrorCodes).toContain("IMAGE_GENERATION_UNCONFIGURED");
        expect(allErrorCodes).toContain("IMAGE_GENERATION_FAILED");

        const approved = createMessageRequestSchema.parse({
            content: "可以，按这个实现",
            mode: "build",
            clientMessageId: "msg-design-approve",
            approvedDesignArtifactId: "art_design_1",
        });
        expect(approved.approvedDesignArtifactId).toBe("art_design_1");

        const invalidBoth = createMessageRequestSchema.safeParse({
            content: "conflict",
            mode: "build",
            clientMessageId: "msg-design-conflict",
            approvedDesignArtifactId: "art_1",
            parentDesignArtifactId: "art_2",
        });
        expect(invalidBoth.success).toBe(false);

        const card = designCardMetadataSchema.parse({
            designArtifactId: "art_design_1",
            revision: 1,
            assetId: "asset_1",
            baseVersionId: null,
            summary: "Minimalist task board design",
            designTokensPreview: { primary: "#2563eb" },
            promptDigest: "abc123",
        });
        expect(card.revision).toBe(1);
    });
});
