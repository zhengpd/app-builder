import { describe, expect, it } from "vite-plus/test";
import {
    decryptAead,
    deriveHkdfKey,
    detectAllowedImageMime,
    encryptAead,
    generateRecoveryCode,
    sha256Hex,
} from "./crypto.js";

describe("crypto and MIME magic-byte utilities", () => {
    it("round-trips HKDF-derived AEAD encryption and rejects wrong key", () => {
        const key1 = deriveHkdfKey(
            "device-token-1",
            "server-secret-min-32-bytes-long!!",
            "recovery",
        );
        const key2 = deriveHkdfKey(
            "device-token-2",
            "server-secret-min-32-bytes-long!!",
            "recovery",
        );

        const cipher = encryptAead("session-secret-token", key1);
        expect(decryptAead(cipher, key1)).toBe("session-secret-token");
        expect(() => decryptAead(cipher, key2)).toThrow();
    });

    it("generates formatted high-entropy recovery codes and deterministic hashes", () => {
        const code = generateRecoveryCode();
        expect(code.startsWith("AB-")).toBe(true);
        expect(code.length).toBeGreaterThanOrEqual(40);
        expect(sha256Hex(code)).toHaveLength(64);
    });

    it("detects valid image magic bytes and rejects spoofed text/SVG payloads", () => {
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
        const fakeSvg = Buffer.from("<svg><script>alert(1)</script></svg>", "utf8");

        expect(detectAllowedImageMime(png)).toBe("image/png");
        expect(detectAllowedImageMime(jpeg)).toBe("image/jpeg");
        expect(detectAllowedImageMime(fakeSvg)).toBeNull();
    });
});
