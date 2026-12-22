import {
    createRemixGrantRequestSchema,
    createShareRequestSchema,
    publicDemoSessionRequestSchema,
    publicRemixRequestSchema,
    updateAssetRedistributionRequestSchema,
} from "@app-builder/contracts";
import type { AppServer } from "../create-base-server.js";
import {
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
            });
            return reply.code(201).send({ data: copied });
        },
    );

    app.post<{ Params: { shareToken: string } }>(
        "/api/v1/public/shares/:shareToken/demo-session",
        async (req) => {
            const body = publicDemoSessionRequestSchema.parse(req.body ?? {});
            const visitorToken =
                parseCookies(req.headers.cookie).ab_demo ?? generateOpaqueToken(16);
            const res = await enterOrLogoutDemoSession(deps.db, {
                shareToken: req.params.shareToken,
                visitorToken,
                action: "enter",
                reenter: body.reenter,
            });
            return { data: res };
        },
    );
}

export function registerSharingRoutes(app: AppServer, deps: ApiDependencies): void {
    registerOwnerShareRoutes(app, deps);
    registerRemixGrantRoutes(app, deps);
    registerPublicShareRoutes(app, deps);
}
