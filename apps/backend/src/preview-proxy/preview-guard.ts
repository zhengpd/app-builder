import { z } from "zod";
import { AppError } from "../domains/errors.js";

const WRITE_HTTP_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export interface PreviewGenerationCheckInput {
    readonly method: string;
    readonly previewRuntimeGeneration: number;
    readonly envRuntimeGeneration: number;
    readonly previewVersionId?: string;
    readonly envActiveVersionId?: string;
}

export type PreviewGenerationCheckResult =
    | {
          readonly ok: true;
          readonly stale: boolean;
      }
    | {
          readonly ok: false;
          readonly statusCode: 409;
          readonly code: "PREVIEW_VERSION_STALE";
          readonly message: string;
          readonly details: {
              readonly previewRuntimeGeneration: number;
              readonly envRuntimeGeneration: number;
              readonly latestVersionId?: string;
          };
      };

export function validatePreviewGeneration(
    input: PreviewGenerationCheckInput,
): PreviewGenerationCheckResult {
    const generationMismatch = input.previewRuntimeGeneration !== input.envRuntimeGeneration;
    const versionMismatch =
        Boolean(input.previewVersionId && input.envActiveVersionId) &&
        input.previewVersionId !== input.envActiveVersionId;
    const stale = generationMismatch || versionMismatch;
    const isWriteMethod = WRITE_HTTP_METHODS.has(input.method.toUpperCase());

    if (stale && isWriteMethod) {
        return {
            ok: false,
            statusCode: 409,
            code: "PREVIEW_VERSION_STALE",
            message: "Preview runtime generation is stale; reload before submitting changes",
            details: {
                previewRuntimeGeneration: input.previewRuntimeGeneration,
                envRuntimeGeneration: input.envRuntimeGeneration,
                latestVersionId: input.envActiveVersionId,
            },
        };
    }

    return { ok: true, stale };
}

export function assertPreviewGeneration(input: PreviewGenerationCheckInput): void {
    const result = validatePreviewGeneration(input);
    if (!result.ok) {
        throw new AppError({
            statusCode: result.statusCode,
            code: result.code,
            message: result.message,
            retryable: false,
            details: result.details,
        });
    }
}

export interface PreviewSecurityHeaderOptions {
    readonly appOrigin: string;
    readonly allowLocalhost?: boolean;
}

export interface PreviewSecurityHeaders {
    readonly "Content-Security-Policy": string;
    readonly "X-Content-Type-Options": "nosniff";
    readonly "Referrer-Policy": "no-referrer";
    readonly "Permissions-Policy": string;
}

export function buildPreviewSecurityHeaders(
    options: PreviewSecurityHeaderOptions,
): PreviewSecurityHeaders {
    const frameAncestors = options.allowLocalhost
        ? `${options.appOrigin} http://localhost:*`
        : options.appOrigin;
    const csp = [
        "default-src 'self'",
        "connect-src 'self' ws: wss:",
        "img-src 'self' data: blob:",
        "style-src 'self' 'unsafe-inline'",
        "script-src 'self'",
        `frame-ancestors ${frameAncestors}`,
    ].join("; ");

    return {
        "Content-Security-Policy": `${csp};`,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    };
}

const rectSchema = z.object({
    x: z.number().finite(),
    y: z.number().finite(),
    width: z.number().finite().nonnegative(),
    height: z.number().finite().nonnegative(),
});

const visualEditEnvelopeBaseSchema = z.object({
    channel: z.literal("ab.visual_edit.v1"),
    previewId: z.string().min(1).max(128),
    nonce: z.string().min(8).max(128),
});

export const visualEditMessageSchema = z.discriminatedUnion("type", [
    visualEditEnvelopeBaseSchema.extend({
        type: z.literal("ab:toggle_select_mode"),
        payload: z.object({ enabled: z.boolean() }),
    }),
    visualEditEnvelopeBaseSchema.extend({
        type: z.literal("ab:element_selected"),
        payload: z.object({
            route: z.string().min(1),
            versionId: z.string().min(1),
            sourceFile: z.string().min(1),
            line: z.number().int().positive(),
            col: z.number().int().positive(),
            componentName: z.string().optional(),
            selector: z.string().min(1),
            textPreview: z.string().max(240),
            rect: rectSchema,
        }),
    }),
    visualEditEnvelopeBaseSchema.extend({
        type: z.literal("ab:request_region_capture"),
        payload: z.object({ rect: rectSchema }),
    }),
    visualEditEnvelopeBaseSchema.extend({
        type: z.literal("ab:region_capture_result"),
        payload: z.object({
            dataUrl: z.string().startsWith("data:image/png;base64,"),
            rect: rectSchema,
        }),
    }),
    visualEditEnvelopeBaseSchema.extend({
        type: z.literal("ab:route_changed"),
        payload: z.object({ route: z.string().min(1) }),
    }),
]);

export type VisualEditMessage = z.infer<typeof visualEditMessageSchema>;

export interface ValidateVisualEditMessageInput {
    readonly origin: string;
    readonly expectedOrigin: string;
    readonly expectedPreviewId: string;
    readonly expectedNonce: string;
    readonly data: unknown;
}

export type ValidateVisualEditMessageResult =
    | { readonly ok: true; readonly message: VisualEditMessage }
    | { readonly ok: false; readonly reason: string };

export function validateVisualEditMessage(
    input: ValidateVisualEditMessageInput,
): ValidateVisualEditMessageResult {
    if (input.origin !== input.expectedOrigin) {
        return { ok: false, reason: "origin_mismatch" };
    }
    const parsed = visualEditMessageSchema.safeParse(input.data);
    if (!parsed.success) {
        return { ok: false, reason: "invalid_payload_schema" };
    }
    if (parsed.data.previewId !== input.expectedPreviewId) {
        return { ok: false, reason: "preview_id_mismatch" };
    }
    if (parsed.data.nonce !== input.expectedNonce) {
        return { ok: false, reason: "nonce_mismatch" };
    }
    return { ok: true, message: parsed.data };
}
