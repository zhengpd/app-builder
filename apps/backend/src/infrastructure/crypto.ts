import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

const AES_ALGO = "aes-256-gcm";
const IV_BYTES = 12;

export function sha256Hex(input: string | Buffer): string {
    return createHash("sha256").update(input).digest("hex");
}

export function generateOpaqueToken(bytes = 32): string {
    return randomBytes(bytes).toString("base64url");
}

export function generateRecoveryCode(): string {
    const raw = randomBytes(20).toString("hex").toUpperCase();
    return `AB-${raw.slice(0, 8)}-${raw.slice(8, 16)}-${raw.slice(16, 24)}-${raw.slice(24, 32)}-${raw.slice(32, 40)}`;
}

export function deriveHkdfKey(ikm: string, salt: string, info: string): Buffer {
    const derived = hkdfSync(
        "sha256",
        Buffer.from(ikm, "utf8"),
        Buffer.from(salt, "utf8"),
        Buffer.from(info, "utf8"),
        32,
    );
    return Buffer.from(derived);
}

export function encryptAead(plaintext: string, key: Buffer): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(AES_ALGO, key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptAead(encoded: string, key: Buffer): string {
    const parts = encoded.split(".");
    if (parts.length !== 3) {
        throw new Error("Invalid AEAD payload format");
    }
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64!, "base64url");
    const tag = Buffer.from(tagB64!, "base64url");
    const data = Buffer.from(dataB64!, "base64url");
    const decipher = createDecipheriv(AES_ALGO, key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function detectAllowedImageMime(buf: Buffer): string | null {
    if (buf.length < 12) {
        return null;
    }
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        return "image/png";
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
        return "image/jpeg";
    }
    if (
        buf.subarray(0, 6).toString("ascii") === "GIF89a" ||
        buf.subarray(0, 6).toString("ascii") === "GIF87a"
    ) {
        return "image/gif";
    }
    if (
        buf.subarray(0, 4).toString("ascii") === "RIFF" &&
        buf.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
        return "image/webp";
    }
    return null;
}

const ALLOWED_MP4_BRANDS = new Set([
    "isom",
    "iso2",
    "iso5",
    "iso6",
    "mp41",
    "mp42",
    "avc1",
    "M4V ",
    "MSNV",
    "dash",
    "f4v ",
]);

export function detectAllowedVideoMime(buf: Buffer): "video/mp4" | "video/webm" | null {
    if (buf.length < 12) {
        return null;
    }
    if (buf.subarray(4, 8).toString("ascii") === "ftyp") {
        const majorBrand = buf.subarray(8, 12).toString("ascii");
        return ALLOWED_MP4_BRANDS.has(majorBrand) ? "video/mp4" : null;
    }
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
        return "video/webm";
    }
    return null;
}
