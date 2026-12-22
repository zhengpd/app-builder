import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { randomUuid } from "./uuid.js";

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("randomUuid", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("returns RFC 4122 v4 UUIDs in a secure context", () => {
        const value = randomUuid();
        expect(value).toMatch(UUID_V4_PATTERN);
    });

    it("returns RFC 4122 v4 UUIDs when crypto.randomUUID is unavailable over plain HTTP", () => {
        vi.stubGlobal("crypto", {
            getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
        });

        const values = new Set(Array.from({ length: 500 }, () => randomUuid()));
        expect(values.size).toBe(500);
        for (const value of values) {
            expect(value).toMatch(UUID_V4_PATTERN);
        }
    });
});
