import { createHmac, timingSafeEqual } from "node:crypto";

export interface PreviewTicketPayload {
    readonly previewId: string;
    readonly subdomainLabel: string;
    readonly exp: number;
}

export interface VerifiedPreviewTicket {
    readonly previewId: string;
    readonly subdomainLabel: string;
}

export interface PreviewCookiePayload {
    readonly previewId: string;
    readonly subdomainLabel: string;
    readonly runtimeGeneration: number;
    readonly exp: number;
}

export interface VerifiedPreviewCookie {
    readonly previewId: string;
    readonly subdomainLabel: string;
    readonly runtimeGeneration: number;
}

type TokenPurpose = "ticket" | "cookie";

function computeHmac(secret: string, purpose: TokenPurpose, encodedPayload: string): Buffer {
    return createHmac("sha256", secret).update(`${purpose}.${encodedPayload}`).digest();
}

function signPayload(secret: string, purpose: TokenPurpose, payload: object): string {
    const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = computeHmac(secret, purpose, encodedPayload).toString("base64url");
    return `${encodedPayload}.${sig}`;
}

function verifyAndDecode(
    secret: string,
    purpose: TokenPurpose,
    token: string,
): Record<string, unknown> | null {
    const dotIndex = token.indexOf(".");
    if (dotIndex <= 0 || dotIndex !== token.lastIndexOf(".")) {
        return null;
    }
    const encodedPayload = token.slice(0, dotIndex);
    const providedSig = token.slice(dotIndex + 1);
    if (!providedSig) {
        return null;
    }
    const expectedBuf = computeHmac(secret, purpose, encodedPayload);
    const providedBuf = Buffer.from(providedSig, "base64url");
    if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
        return null;
    }
    try {
        const decoded: unknown = JSON.parse(
            Buffer.from(encodedPayload, "base64url").toString("utf8"),
        );
        if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
            return null;
        }
        return decoded as Record<string, unknown>;
    } catch {
        return null;
    }
}

function isValidBaseClaims(
    claims: Record<string, unknown>,
    expectedSubdomain: string,
): claims is Record<string, unknown> & PreviewTicketPayload {
    if (typeof claims.previewId !== "string" || claims.previewId.length === 0) {
        return false;
    }
    if (typeof claims.subdomainLabel !== "string" || claims.subdomainLabel.length === 0) {
        return false;
    }
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || Date.now() > claims.exp) {
        return false;
    }
    return claims.subdomainLabel.toLowerCase() === expectedSubdomain.toLowerCase();
}

export function signPreviewTicket(secret: string, payload: PreviewTicketPayload): string {
    return signPayload(secret, "ticket", {
        previewId: payload.previewId,
        subdomainLabel: payload.subdomainLabel,
        exp: payload.exp,
    });
}

export function verifyPreviewTicket(
    secret: string,
    token: string,
    expectedSubdomain: string,
): VerifiedPreviewTicket | null {
    const claims = verifyAndDecode(secret, "ticket", token);
    if (!claims || !isValidBaseClaims(claims, expectedSubdomain)) {
        return null;
    }
    return {
        previewId: claims.previewId,
        subdomainLabel: claims.subdomainLabel,
    };
}

export function signPreviewCookie(secret: string, payload: PreviewCookiePayload): string {
    return signPayload(secret, "cookie", {
        previewId: payload.previewId,
        subdomainLabel: payload.subdomainLabel,
        runtimeGeneration: payload.runtimeGeneration,
        exp: payload.exp,
    });
}

export function verifyPreviewCookie(
    secret: string,
    cookieValue: string,
    expectedSubdomain: string,
): VerifiedPreviewCookie | null {
    const claims = verifyAndDecode(secret, "cookie", cookieValue);
    if (!claims || !isValidBaseClaims(claims, expectedSubdomain)) {
        return null;
    }
    const gen = claims.runtimeGeneration;
    if (typeof gen !== "number" || !Number.isInteger(gen) || gen < 1) {
        return null;
    }
    return {
        previewId: claims.previewId,
        subdomainLabel: claims.subdomainLabel,
        runtimeGeneration: gen,
    };
}
