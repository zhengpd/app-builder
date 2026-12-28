import {
    createRemixGrantRequestSchema,
    createShareRequestSchema,
    publicDemoSessionRequestSchema,
    publicRemixRequestSchema,
    updateAssetRedistributionRequestSchema,
} from "@app-builder/contracts";
import type { AppServer } from "../create-base-server.js";
import {
    appendSetCookie,
    assertCsrfOrigin,
    parseCookies,
    requireIdempotencyKey,
    requireSession,
    type ApiDependencies,
} from "../http-helpers.js";
import {
    createOrRotateShare,
    enterOrLogoutDemoSession,
    getActiveShareForOwner,
    revokeProjectShare,
} from "../../domains/sharing/sharing-service.js";
import {
    grantVersionRemix,
    remixPublicShare,
    setAssetRedistributionGrant,
} from "../../domains/sharing/remix-service.js";
import { generateOpaqueToken } from "../../infrastructure/crypto.js";
import {
    getPublicShareInfo,
    revokeVersionRemixGrant,
} from "../../domains/sharing/share-query-service.js";

function registerOwnerShareRoutes(app: AppServer, deps: ApiDependencies): void {
    app.get<{ Params: { projectId: string } }>("/api/v1/projects/:projectId/share", async (req) => {
        const ctx = await requireSession(req, deps);
        const share = await getActiveShareForOwner(deps.db, {
            workspaceId: ctx.workspaceId,
            userId: ctx.userId,
            projectPublicId: req.params.projectId,
            shareSecret: deps.env.AB_SHARE_CREDENTIAL_KEY_V1,
            appOrigin: deps.env.AB_APP_ORIGIN,
        });
        return { data: share };
    });

    app.post<{ Params: { projectId: string } }>(
        "/api/v1/projects/:projectId/share",
        async (req, reply) => {
            assertCsrfOrigin(req, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(req, deps);
            requireIdempotencyKey(req);
            const body = createShareRequestSchema.parse(req.body ?? {});
            const created = await createOrRotateShare(deps.db, {
                workspaceId: ctx.workspaceId,
                userId: ctx.userId,
                projectPublicId: req.params.projectId,
                expiresIn: body.expiresIn,
                shareSecret: deps.env.AB_SHARE_CREDENTIAL_KEY_V1,
                appOrigin: deps.env.AB_APP_ORIGIN,
            });
            return reply.code(201).send({ data: created });
        },
    );

    app.delete<{ Params: { projectId: string } }>(
        "/api/v1/projects/:projectId/share",
        async (req) => {
            assertCsrfOrigin(req, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(req, deps);
            await revokeProjectShare(deps.db, ctx.workspaceId, ctx.userId, req.params.projectId);
            return { data: { revoked: true } };
        },
    );
}

function registerRemixGrantRoutes(app: AppServer, deps: ApiDependencies): void {
    app.put<{ Params: { projectId: string; assetId: string } }>(
        "/api/v1/projects/:projectId/assets/:assetId/redistribution-grant",
        async (req) => {
            assertCsrfOrigin(req, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(req, deps);
            const body = updateAssetRedistributionRequestSchema.parse(req.body);
            const res = await setAssetRedistributionGrant(deps.db, {
                workspaceId: ctx.workspaceId,
                userId: ctx.userId,
                projectPublicId: req.params.projectId,
                assetPublicId: req.params.assetId,
                granted: body.granted,
            });
            return { data: res };
        },
    );

    app.post<{ Params: { projectId: string } }>(
        "/api/v1/projects/:projectId/share/remix-grant",
        async (req, reply) => {
            assertCsrfOrigin(req, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(req, deps);
            requireIdempotencyKey(req);
            const body = createRemixGrantRequestSchema.parse(req.body);
            const grant = await grantVersionRemix(deps.db, {
                workspaceId: ctx.workspaceId,
                userId: ctx.userId,
                projectPublicId: req.params.projectId,
                versionPublicId: body.versionId,
            });
            return reply.code(201).send({ data: grant });
        },
    );
}

function registerPublicShareRoutes(app: AppServer, deps: ApiDependencies): void {
    app.post<{ Params: { shareToken: string } }>(
        "/api/v1/public/shares/:shareToken/remix",
        async (req, reply) => {
            assertCsrfOrigin(req, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(req, deps);
            requireIdempotencyKey(req);
            const body = publicRemixRequestSchema.parse(req.body);
            const copied = await remixPublicShare(deps.db, {
                shareToken: req.params.shareToken,
                expectedVersionId: body.expectedVersionId,
                targetWorkspaceId: ctx.workspaceId,
                targetUserId: ctx.userId,
                objectStore: deps.objectStore,
            });
            return reply.code(201).send({ data: copied });
        },
    );

    app.post<{ Params: { shareToken: string } }>(
        "/api/v1/public/shares/:shareToken/demo-session",
        async (req, reply) => {
            assertCsrfOrigin(req, deps.env.AB_APP_ORIGIN);
            const body = publicDemoSessionRequestSchema.parse(req.body ?? {});
            const existing = parseCookies(req.headers.cookie).ab_demo;
            const visitorToken = existing ?? generateOpaqueToken(16);
            if (!existing) {
                appendSetCookie(reply, "ab_demo", visitorToken, {
                    maxAgeSec: 90 * 24 * 60 * 60,
                    secure: deps.env.NODE_ENV === "production",
                });
            }
            const res = await enterOrLogoutDemoSession(deps.db, {
                shareToken: req.params.shareToken,
                visitorToken,
                action: "enter",
                reenter: body.reenter,
                env: deps.env,
            });
            return { data: res };
        },
    );
}

export function registerSharingRoutes(app: AppServer, deps: ApiDependencies): void {
    registerOwnerShareRoutes(app, deps);
    registerRemixGrantRoutes(app, deps);
    registerPublicShareRoutes(app, deps);

    app.get<{ Params: { shareToken: string } }>(
        "/api/v1/public/shares/:shareToken",
        async (request) => {
            const result = await getPublicShareInfo(deps.db, request.params.shareToken);
            return { data: result };
        },
    );

    app.post<{ Params: { shareToken: string } }>(
        "/api/v1/public/shares/:shareToken/demo-session/logout",
        async (request, reply) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const existing = parseCookies(request.headers.cookie).ab_demo;
            const visitorToken = existing ?? generateOpaqueToken(16);
            if (!existing) {
                appendSetCookie(reply, "ab_demo", visitorToken, {
                    maxAgeSec: 90 * 24 * 60 * 60,
                    secure: deps.env.NODE_ENV === "production",
                });
            }
            const result = await enterOrLogoutDemoSession(deps.db, {
                shareToken: request.params.shareToken,
                visitorToken,
                action: "logout",
            });
            return { data: result };
        },
    );

    app.delete<{ Params: { projectId: string } }>(
        "/api/v1/projects/:projectId/share/remix-grant",
        async (request) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            await revokeVersionRemixGrant(
                deps.db,
                ctx.workspaceId,
                ctx.userId,
                request.params.projectId,
            );
            return { data: { revoked: true } };
        },
    );
}
