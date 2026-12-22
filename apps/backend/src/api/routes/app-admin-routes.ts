import { appAdminBootstrapRequestSchema, appAdminResetRequestSchema } from "@app-builder/contracts";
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
    bootstrapAppAdmin,
    getAppAdminState,
    resetAppAdmin,
    type AppAdminRuntimeDelivery,
} from "../../domains/app-admin/app-admin-service.js";
import { createSandboxProvider } from "../../infrastructure/sandbox/create-sandbox-provider.js";

type ProjectParams = { projectId: string };

function buildRuntimeDelivery(deps: ApiDependencies): AppAdminRuntimeDelivery | undefined {
    if (!deps.env.AB_SANDBOX_PROVIDER) {
        return undefined;
    }
    return {
        sandboxProvider: createSandboxProvider(deps.env),
        bootstrapSecret: deps.env.AB_PREVIEW_COOKIE_SECRET,
    };
}

function registerAppAdminBootstrap(app: AppServer, deps: ApiDependencies): void {
    app.post<{ Params: ProjectParams }>(
        "/api/v1/projects/:projectId/app-admin/bootstrap",
        async (request, reply) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const idemKey = requireIdempotencyKey(request);
            const body = appAdminBootstrapRequestSchema.parse(request.body);
            const outcome = await runWithIdempotency(
                deps.db,
                {
                    actorScope: `ws:${ctx.workspacePublicId}`,
                    operationType: "app_admin_bootstrap",
                    idempotencyKey: idemKey,
                    requestDigest: sha256Hex(JSON.stringify({ email: body.email })),
                },
                async (tx) => {
                    const created = await bootstrapAppAdmin(tx, {
                        workspaceId: ctx.workspaceId,
                        userId: ctx.userId,
                        projectPublicId: request.params.projectId,
                        email: body.email,
                        password: body.password,
                        credentialSecret: deps.env.AB_PREVIEW_COOKIE_SECRET,
                        runtimeDelivery: buildRuntimeDelivery(deps),
                    });
                    return { statusCode: 201, payload: { data: created } };
                },
            );
            return reply.code(outcome.statusCode).send(outcome.payload);
        },
    );
}

function registerAppAdminReset(app: AppServer, deps: ApiDependencies): void {
    app.post<{ Params: ProjectParams }>(
        "/api/v1/projects/:projectId/app-admin/reset",
        async (request, reply) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const idemKey = requireIdempotencyKey(request);
            const body = appAdminResetRequestSchema.parse(request.body);
            const outcome = await runWithIdempotency(
                deps.db,
                {
                    actorScope: `ws:${ctx.workspacePublicId}`,
                    operationType: "app_admin_reset",
                    idempotencyKey: idemKey,
                    requestDigest: sha256Hex(JSON.stringify({ confirmed: body.confirmed })),
                },
                async (tx) => {
                    const reset = await resetAppAdmin(tx, {
                        workspaceId: ctx.workspaceId,
                        userId: ctx.userId,
                        projectPublicId: request.params.projectId,
                        newPassword: body.newPassword,
                        credentialSecret: deps.env.AB_PREVIEW_COOKIE_SECRET,
                        runtimeDelivery: buildRuntimeDelivery(deps),
                    });
                    return { statusCode: 200, payload: { data: reset } };
                },
            );
            return reply.code(outcome.statusCode).send(outcome.payload);
        },
    );
}

export function registerAppAdminRoutes(app: AppServer, deps: ApiDependencies): void {
    app.get<{ Params: ProjectParams }>("/api/v1/projects/:projectId/app-admin", async (request) => {
        const ctx = await requireSession(request, deps);
        const result = await getAppAdminState(deps.db, ctx.workspaceId, request.params.projectId);
        return { data: result };
    });

    registerAppAdminBootstrap(app, deps);
    registerAppAdminReset(app, deps);
}
