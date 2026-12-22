import { Writable } from "node:stream";
import { describe, expect, it } from "vite-plus/test";
import { createLogger } from "./logger.js";

describe("structured logger redaction", () => {
    it("redacts top-level and nested secrets while preserving snake_case service_name", () => {
        const chunks: string[] = [];
        const stream = new Writable({
            write(chunk, _encoding, callback) {
                chunks.push(String(chunk));
                callback();
            },
        });
        const logger = createLogger("api", "info", stream);
        logger.info(
            {
                api_key: "sk-live-secret",
                recovery_code: "ABCD-1234",
                nested: { token: "tok-secret", password: "pw-secret" },
                req: { headers: { authorization: "Bearer xyz", cookie: "ab_session=123" } },
            },
            "redaction_check",
        );

        const record = JSON.parse(chunks.join("")) as Record<string, unknown>;
        expect(record.service_name).toBe("api");
        expect(record.api_key).toBe("[REDACTED]");
        expect(record.recovery_code).toBe("[REDACTED]");
        expect((record.nested as Record<string, unknown>).token).toBe("[REDACTED]");
        expect((record.nested as Record<string, unknown>).password).toBe("[REDACTED]");
        const headers = (record.req as { headers: Record<string, unknown> }).headers;
        expect(headers.authorization).toBe("[REDACTED]");
        expect(headers.cookie).toBe("[REDACTED]");
    });
});
