import { screenshotConfirmRequestSchema } from "@app-builder/contracts";
import { AppError } from "../../domains/errors.js";
import { runWithIdempotency } from "../../domains/idempotency/idempotency-service.js";
import { confirmPreviewScreenshot } from "../../domains/previews/screenshot-confirm-service.js";
import { detectAllowedImageMime, sha256Hex } from "../../infrastructure/crypto.js";
import type { AppServer } from "../create-base-server.js";
import {
    assertCsrfOrigin,
    requireIdempotencyKey,
    requireSession,
    type ApiDependencies,
} from "../http-helpers.js";

const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;

export function registerScreenshotConfirmRoute(app: AppServer, deps: ApiDependencies): void {
    app.post<{ Params: { projectId: string; operationId: string } }>(
        "/api/v1/projects/:projectId/operations/:operationId/screenshot-confirm",
        { bodyLimit: Math.ceil((MAX_SCREENSHOT_BYTES * 4) / 3) + 1024 },
        async (request, reply) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const idempotencyKey = requireIdempotencyKey(request);
            const { projectId, operationId } = request.params;
            const body = screenshotConfirmRequestSchema.parse(request.body);
            const data = Buffer.from(body.contentBase64, "base64");
            if (
                data.length > MAX_SCREENSHOT_BYTES ||
                detectAllowedImageMime(data) !== "image/png"
            ) {
                throw new AppError({
                    statusCode: 400,
                    code: "VALIDATION_ERROR",
                    message: "The screenshot must be a PNG no larger than 10 MB",
                });
            }
            const digest = sha256Hex(data);
            const outcome = await runWithIdempotency(
                deps.db,
                {
                    actorScope: `ws:${ctx.workspacePublicId}`,
                    operationType: "screenshot_confirm",
                    idempotencyKey,
                    requestDigest: sha256Hex(JSON.stringify([projectId, operationId, digest])),
                },
                async (tx) => ({
                    statusCode: 201,
                    payload: {
                        data: await confirmPreviewScreenshot(tx, deps.objectStore, {
                            workspaceId: ctx.workspaceId,
                            userId: ctx.userId,
                            projectPublicId: projectId,
                            operationPublicId: operationId,
                            data,
                            digest,
                        }),
                    },
                }),
            );
            return reply.code(outcome.statusCode).send(outcome.payload);
        },
    );
}
