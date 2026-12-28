import { z } from "zod";
import type { AppServer } from "../create-base-server.js";
import {
    assertCsrfOrigin,
    requireIdempotencyKey,
    requireSession,
    type ApiDependencies,
} from "../http-helpers.js";
import { runWithIdempotency } from "../../domains/idempotency/idempotency-service.js";
import { sha256Hex } from "../../infrastructure/crypto.js";
import {
    exportVersionZip,
    getCandidateFile,
    getCandidateQuality,
    getCandidateTree,
    getVersionDiff,
    getVersionFile,
    getVersionQuality,
    getVersionTree,
    listProjectVersions,
} from "../../domains/versions/version-query-service.js";
import { remixOwnProject } from "../../domains/sharing/remix-service.js";
import { listVersionRemixAssets } from "../../domains/sharing/share-query-service.js";

const diffQuerySchema = z.object({
    fromVersionId: z.string().min(1).optional(),
    toVersionId: z.string().min(1).optional(),
    toCandidateId: z.string().min(1).optional(),
});

const fileQuerySchema = z.object({ path: z.string().min(1) });
const remixOwnBodySchema = z.object({ sourceVersionId: z.string().min(1) });

type ProjectParams = { projectId: string };
type VersionParams = ProjectParams & { versionId: string };
type CandidateParams = ProjectParams & { candidateId: string };

function registerVersionTreeRoutes(app: AppServer, deps: ApiDependencies): void {
    app.get<{ Params: ProjectParams }>("/api/v1/projects/:projectId/versions", async (request) => {
        const ctx = await requireSession(request, deps);
        const items = await listProjectVersions(deps.db, ctx.workspaceId, request.params.projectId);
        return { data: items };
    });

    app.get<{ Params: VersionParams }>(
        "/api/v1/projects/:projectId/versions/:versionId/tree",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const result = await getVersionTree(
                deps.db,
                deps.env.AB_DATA_ROOT,
                ctx.workspaceId,
                request.params.projectId,
                request.params.versionId,
            );
            return { data: result };
        },
    );

    app.get<{ Params: VersionParams; Querystring: { path?: string } }>(
        "/api/v1/projects/:projectId/versions/:versionId/file",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const query = fileQuerySchema.parse(request.query ?? {});
            const result = await getVersionFile(
                deps.db,
                deps.env.AB_DATA_ROOT,
                ctx.workspaceId,
                request.params.projectId,
                request.params.versionId,
                query.path,
            );
            return { data: result };
        },
    );
}

function registerCandidateAndDiffRoutes(app: AppServer, deps: ApiDependencies): void {
    app.get<{ Params: CandidateParams }>(
        "/api/v1/projects/:projectId/candidates/:candidateId/tree",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const result = await getCandidateTree(
                deps.db,
                deps.env.AB_DATA_ROOT,
                ctx.workspaceId,
                request.params.projectId,
                request.params.candidateId,
            );
            return { data: result };
        },
    );

    app.get<{ Params: CandidateParams; Querystring: { path?: string } }>(
        "/api/v1/projects/:projectId/candidates/:candidateId/file",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const query = fileQuerySchema.parse(request.query ?? {});
            const result = await getCandidateFile(
                deps.db,
                deps.env.AB_DATA_ROOT,
                ctx.workspaceId,
                request.params.projectId,
                request.params.candidateId,
                query.path,
            );
            return { data: result };
        },
    );

    app.get<{ Params: ProjectParams; Querystring: Record<string, string | undefined> }>(
        "/api/v1/projects/:projectId/versions/diff",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const query = diffQuerySchema.parse(request.query ?? {});
            const result = await getVersionDiff(
                deps.db,
                deps.env.AB_DATA_ROOT,
                ctx.workspaceId,
                request.params.projectId,
                query,
            );
            return { data: result };
        },
    );
}

function registerQualityAndExportRoutes(app: AppServer, deps: ApiDependencies): void {
    app.get<{ Params: CandidateParams }>(
        "/api/v1/projects/:projectId/candidates/:candidateId/quality",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const result = await getCandidateQuality(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
                request.params.candidateId,
            );
            return { data: result };
        },
    );

    app.get<{ Params: VersionParams }>(
        "/api/v1/projects/:projectId/versions/:versionId/quality",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const result = await getVersionQuality(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
                request.params.versionId,
            );
            return { data: result };
        },
    );

    app.post<{ Params: VersionParams }>(
        "/api/v1/projects/:projectId/versions/:versionId/export",
        async (request, reply) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const result = await exportVersionZip(
                deps.db,
                deps.env.AB_DATA_ROOT,
                ctx.workspaceId,
                request.params.projectId,
                request.params.versionId,
            );
            reply.header("Content-Type", "application/zip");
            reply.header(
                "Content-Disposition",
                `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
            );
            return reply.send(result.zip);
        },
    );
}

export function registerVersionRoutes(app: AppServer, deps: ApiDependencies): void {
    registerVersionTreeRoutes(app, deps);
    registerCandidateAndDiffRoutes(app, deps);
    registerQualityAndExportRoutes(app, deps);

    app.post<{ Params: ProjectParams }>(
        "/api/v1/projects/:projectId/remix",
        async (request, reply) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const idemKey = requireIdempotencyKey(request);
            const body = remixOwnBodySchema.parse(request.body);
            const outcome = await runWithIdempotency(
                deps.db,
                {
                    actorScope: `ws:${ctx.workspacePublicId}`,
                    operationType: "remix_own",
                    idempotencyKey: idemKey,
                    requestDigest: sha256Hex(JSON.stringify(body)),
                },
                async (tx) => {
                    const created = await remixOwnProject(tx, {
                        workspaceId: ctx.workspaceId,
                        userId: ctx.userId,
                        projectPublicId: request.params.projectId,
                        sourceVersionPublicId: body.sourceVersionId,
                        objectStore: deps.objectStore,
                    });
                    return { statusCode: 201, payload: { data: created } };
                },
            );
            return reply.code(outcome.statusCode).send(outcome.payload);
        },
    );

    app.get<{ Params: VersionParams }>(
        "/api/v1/projects/:projectId/versions/:versionId/remix-assets",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const result = await listVersionRemixAssets(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
                request.params.versionId,
            );
            return { data: result };
        },
    );
}
