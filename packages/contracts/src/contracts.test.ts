import { describe, expect, it } from "vite-plus/test";
import {
    allErrorCodes,
    apiErrorEnvelopeSchema,
    createErrorEnvelope,
    createSuccessEnvelopeSchema,
    healthLiveSchema,
    operationStatuses,
} from "./index.js";
import { z } from "zod";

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
});
