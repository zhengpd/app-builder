import { z } from "zod";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppServer } from "../create-base-server.js";
import { assertCsrfOrigin, requireSession, type ApiDependencies } from "../http-helpers.js";
import { findOwnedReadyAsset, uploadWorkspaceAsset } from "../../domains/assets/asset-service.js";

const base64AssetUploadSchema = z.object({
    filename: z.string().trim().min(1).max(200),
    contentBase64: z.string().min(1),
    projectId: z.string().min(1).optional(),
});

function parseSingleByteRange(
    rangeHeader: string,
    totalSize: number,
): { start: number; end: number } | "multi" | "invalid" {
    const trimmed = rangeHeader.trim();
    if (trimmed.includes(",")) return "multi";
    const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
    if (!match) return "invalid";
    const [, rawStart, rawEnd] = match;
    if (!rawStart && !rawEnd) return "invalid";
    if (!rawStart && rawEnd) {
        const suffix = Number(rawEnd);
        if (!Number.isInteger(suffix) || suffix <= 0) return "invalid";
        return { start: Math.max(0, totalSize - suffix), end: totalSize - 1 };
    }
    const start = Number(rawStart);
    const end = rawEnd ? Math.min(totalSize - 1, Number(rawEnd)) : totalSize - 1;
    if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start > end ||
        start >= totalSize
    ) {
        return "invalid";
    }
    return { start, end };
}

async function handleGetAssetContent(
    deps: ApiDependencies,
    request: FastifyRequest<{ Params: { assetId: string } }>,
    reply: FastifyReply,
) {
    const ctx = await requireSession(request, deps);
    const asset = await findOwnedReadyAsset(deps.db, ctx.workspaceId, request.params.assetId);
    const canStream = Boolean(deps.objectStore.stat && deps.objectStore.createReadStream);
    const totalSize = canStream
        ? (await deps.objectStore.stat!(asset.storageKey)).sizeBytes
        : Number(asset.sizeBytes);
    const rangeHeader = request.headers.range;

    reply.header("Content-Type", asset.mimeType);
    reply.header("Accept-Ranges", "bytes");
    reply.header("Cache-Control", "private, max-age=60");
    reply.header("X-Content-Type-Options", "nosniff");

    if (typeof rangeHeader === "string" && totalSize > 0) {
        const parsed = parseSingleByteRange(rangeHeader, totalSize);
        if (parsed === "invalid") {
            reply.header("Content-Range", `bytes */${totalSize}`);
            return reply.code(416).send();
        }
        if (parsed !== "multi") {
            const chunkLen = parsed.end - parsed.start + 1;
            reply.code(206);
            reply.header("Content-Range", `bytes ${parsed.start}-${parsed.end}/${totalSize}`);
            reply.header("Content-Length", String(chunkLen));
            if (canStream) {
                return reply.send(
                    deps.objectStore.createReadStream!(asset.storageKey, {
                        start: parsed.start,
                        end: parsed.end,
                    }),
                );
            }
            const full = await deps.objectStore.get(asset.storageKey);
            return reply.send(full.subarray(parsed.start, parsed.end + 1));
        }
    }

    reply.header("Content-Length", String(totalSize));
    if (canStream) return reply.send(deps.objectStore.createReadStream!(asset.storageKey));
    return reply.send(await deps.objectStore.get(asset.storageKey));
}

export function registerAssetRoutes(app: AppServer, deps: ApiDependencies): void {
    app.post("/api/v1/assets", async (request, reply) => {
        assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
        const ctx = await requireSession(request, deps);
        const body = base64AssetUploadSchema.parse(request.body);
        const uploaded = await uploadWorkspaceAsset(deps.db, deps.objectStore, {
            workspaceId: ctx.workspaceId,
            userId: ctx.userId,
            projectPublicId: body.projectId,
            originalFilename: body.filename,
            data: Buffer.from(body.contentBase64, "base64"),
        });
        return reply.code(201).send({ data: uploaded });
    });

    app.get<{ Params: { assetId: string } }>("/api/v1/assets/:assetId/content", (request, reply) =>
        handleGetAssetContent(deps, request, reply),
    );
}
