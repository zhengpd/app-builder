import { z } from "zod";
import type { AppServer } from "../create-base-server.js";
import { assertCsrfOrigin, requireSession, type ApiDependencies } from "../http-helpers.js";
import { readOwnedAsset, uploadWorkspaceAsset } from "../../domains/assets/asset-service.js";

const base64AssetUploadSchema = z.object({
    filename: z.string().trim().min(1).max(200),
    contentBase64: z.string().min(1),
    projectId: z.string().min(1).optional(),
});

export function registerAssetRoutes(app: AppServer, deps: ApiDependencies): void {
    app.post("/api/v1/assets", async (request, reply) => {
        assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
        const ctx = await requireSession(request, deps);
        const body = base64AssetUploadSchema.parse(request.body);
        const buffer = Buffer.from(body.contentBase64, "base64");
        const uploaded = await uploadWorkspaceAsset(deps.db, deps.objectStore, {
            workspaceId: ctx.workspaceId,
            userId: ctx.userId,
            projectPublicId: body.projectId,
            originalFilename: body.filename,
            data: buffer,
        });
        return reply.code(201).send({ data: uploaded });
    });

    app.get<{ Params: { assetId: string } }>(
        "/api/v1/assets/:assetId/content",
        async (request, reply) => {
            const ctx = await requireSession(request, deps);
            const asset = await readOwnedAsset(
                deps.db,
                deps.objectStore,
                ctx.workspaceId,
                request.params.assetId,
            );
            reply.header("Content-Type", asset.mimeType);
            reply.header("X-Content-Type-Options", "nosniff");
            return reply.send(asset.data);
        },
    );
}
