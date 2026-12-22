import { createPreviewSessionRequestSchema } from "@app-builder/contracts";
import type { AppServer } from "../create-base-server.js";
import {
    assertCsrfOrigin,
    requireIdempotencyKey,
    requireSession,
    type ApiDependencies,
} from "../http-helpers.js";
import { runWithIdempotency } from "../../domains/idempotency/idempotency-service.js";
import { sha256Hex } from "../../infrastructure/crypto.js";
import { createPreviewSession, getPreviewDetail } from "../../domains/previews/preview-service.js";

type ProjectParams = { projectId: string };
type PreviewParams = ProjectParams & { previewId: string };

export function registerPreviewRoutes(app: AppServer, deps: ApiDependencies): void {
    app.post<{ Params: ProjectParams }>(
        "/api/v1/projects/:projectId/previews/session",
        async (request, reply) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const idemKey = requireIdempotencyKey(request);
            const body = createPreviewSessionRequestSchema.parse(request.body);
            const outcome = await runWithIdempotency(
                deps.db,
                {
                    actorScope: `ws:${ctx.workspacePublicId}`,
                    operationType: "preview_session_create",
                    idempotencyKey: idemKey,
                    requestDigest: sha256Hex(JSON.stringify(body)),
                },
                async (tx) => {
                    const created = await createPreviewSession(tx, deps.env, {
                        workspaceId: ctx.workspaceId,
                        projectPublicId: request.params.projectId,
                        kind: body.kind,
                        versionId: body.versionId,
                        candidateId: body.candidateId,
                    });
                    return { statusCode: 201, payload: { data: created } };
                },
            );
            return reply.code(outcome.statusCode).send(outcome.payload);
        },
    );

    app.get<{ Params: PreviewParams }>(
        "/api/v1/projects/:projectId/previews/:previewId",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const result = await getPreviewDetail(
                deps.db,
                deps.env,
                ctx.workspaceId,
                request.params.projectId,
                request.params.previewId,
            );
            return { data: result };
        },
    );
}
