import {
    createRestoreRequestSchema,
    listProjectsQuerySchema,
    patchProjectMemoryRequestSchema,
    patchProjectRequestSchema,
} from "@app-builder/contracts";
import {
    disableOwnedProjectMemory,
    listOwnedProjectMemories,
} from "../../domains/memory/memory-service.js";
import type { AppServer } from "../create-base-server.js";
import {
    assertCsrfOrigin,
    requireIdempotencyKey,
    requireSession,
    type ApiDependencies,
} from "../http-helpers.js";
import {
    patchOwnedProject,
    restoreTrashedProject,
    trashOwnedProject,
} from "../../domains/projects/project-service.js";
import { listWorkspaceProjects } from "../../domains/projects/project-list-service.js";
import { createIndependentRestore } from "../../domains/versions/restore-service.js";
import {
    getProjectRequirements,
    getProjectWorkspaceSnapshot,
} from "../../domains/projects/project-content-service.js";

function registerProjectReadRoutes(app: AppServer, deps: ApiDependencies): void {
    app.get("/api/v1/projects", async (request) => {
        const ctx = await requireSession(request, deps);
        const query = listProjectsQuerySchema.parse(request.query);
        const { items, nextCursor } = await listWorkspaceProjects(deps.db, ctx.workspaceId, query);
        return { data: items, meta: { hasMore: nextCursor !== null, nextCursor } };
    });

    app.get<{ Params: { projectId: string } }>("/api/v1/projects/:projectId", async (request) => {
        const ctx = await requireSession(request, deps);
        const snapshot = await getProjectWorkspaceSnapshot(
            deps.db,
            ctx.workspaceId,
            request.params.projectId,
        );
        return { data: snapshot, meta: { eventCursor: null } };
    });
}

function registerProjectTrashRoutes(app: AppServer, deps: ApiDependencies): void {
    app.delete<{ Params: { projectId: string } }>(
        "/api/v1/projects/:projectId",
        async (request) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const trashed = await trashOwnedProject(
                deps.db,
                ctx.workspaceId,
                ctx.userId,
                request.params.projectId,
            );
            return {
                data: {
                    id: trashed.publicId,
                    status: trashed.status,
                    deletedAt: trashed.deletedAt?.toISOString() ?? null,
                    purgeAfter: trashed.purgeAfter?.toISOString() ?? null,
                },
            };
        },
    );

    app.post<{ Params: { projectId: string } }>(
        "/api/v1/projects/:projectId/restore-trash",
        async (request) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const restored = await restoreTrashedProject(
                deps.db,
                ctx.workspaceId,
                ctx.userId,
                request.params.projectId,
            );
            return { data: { id: restored.publicId, status: restored.status } };
        },
    );
}

function registerProjectRequirementsRoute(app: AppServer, deps: ApiDependencies): void {
    app.get<{ Params: { projectId: string }; Querystring: { scope?: string } }>(
        "/api/v1/projects/:projectId/requirements",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const scope = request.query?.scope === "lineage" ? "lineage" : "all";
            const result = await getProjectRequirements(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
                scope,
            );
            return { data: result };
        },
    );

    app.get<{ Params: { projectId: string } }>(
        "/api/v1/projects/:projectId/memories",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const result = await listOwnedProjectMemories(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
            );
            return { data: result };
        },
    );

    app.patch<{ Params: { projectId: string; memoryId: string } }>(
        "/api/v1/projects/:projectId/memories/:memoryId",
        async (request) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            patchProjectMemoryRequestSchema.parse(request.body);
            const result = await disableOwnedProjectMemory(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
                request.params.memoryId,
            );
            return { data: result };
        },
    );
}

export function registerProjectRoutes(app: AppServer, deps: ApiDependencies): void {
    registerProjectReadRoutes(app, deps);
    app.patch<{ Params: { projectId: string } }>("/api/v1/projects/:projectId", async (request) => {
        assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
        const ctx = await requireSession(request, deps);
        const body = patchProjectRequestSchema.parse(request.body);
        const updated = await patchOwnedProject(
            deps.db,
            ctx.workspaceId,
            request.params.projectId,
            body,
        );
        return {
            data: {
                id: updated.publicId,
                name: updated.name,
                archivedAt: updated.archivedAt?.toISOString() ?? null,
            },
        };
    });
    registerProjectTrashRoutes(app, deps);
    app.post<{ Params: { projectId: string } }>(
        "/api/v1/projects/:projectId/restores",
        async (request, reply) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            requireIdempotencyKey(request);
            const body = createRestoreRequestSchema.parse(request.body);
            const restored = await createIndependentRestore(deps.db, {
                workspaceId: ctx.workspaceId,
                userId: ctx.userId,
                projectPublicId: request.params.projectId,
                sourceVersionPublicId: body.sourceVersionId,
                expectedCurrentVersionPublicId: body.expectedCurrentVersionId,
            });
            return reply.code(201).send({ data: restored });
        },
    );

    registerProjectRequirementsRoute(app, deps);
}
