import {
    appendInstructionRequestSchema,
    respondInteractionRequestSchema,
    submitProjectRequestSchema,
} from "@app-builder/contracts";
import type { AppServer } from "../create-base-server.js";
import {
    assertCsrfOrigin,
    enforceRateLimit,
    requireIdempotencyKey,
    requireSession,
    type ApiDependencies,
} from "../http-helpers.js";
import { runWithIdempotency } from "../../domains/idempotency/idempotency-service.js";
import { sha256Hex } from "../../infrastructure/crypto.js";
import {
    createFirstProjectSubmission,
    listProjectOperations,
} from "../../domains/operations/operation-service.js";
import {
    appendOperationInstruction,
    controlProjectOperation,
    respondToOperationInteraction,
} from "../../domains/operations/operation-control-service.js";

import { registerScreenshotConfirmRoute } from "./screenshot-confirm-route.js";

function registerControlEndpoints(app: AppServer, deps: ApiDependencies): void {
    const actions = ["interrupt", "resume", "stop"] as const;
    for (const action of actions) {
        app.post<{ Params: { projectId: string; operationId: string } }>(
            `/api/v1/projects/:projectId/operations/:operationId/${action}`,
            async (request) => {
                assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
                const ctx = await requireSession(request, deps);
                const result = await controlProjectOperation(deps.db, {
                    workspaceId: ctx.workspaceId,
                    projectPublicId: request.params.projectId,
                    operationPublicId: request.params.operationId,
                    action,
                });
                return { data: result };
            },
        );
    }
}

function registerInstructionRoute(app: AppServer, deps: ApiDependencies): void {
    app.post<{ Params: { projectId: string; operationId: string } }>(
        "/api/v1/projects/:projectId/operations/:operationId/instructions",
        async (request, reply) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const idemKey = requireIdempotencyKey(request);
            const body = appendInstructionRequestSchema.parse(request.body);
            const outcome = await runWithIdempotency(
                deps.db,
                {
                    actorScope: `ws:${ctx.workspacePublicId}`,
                    operationType: "instruction_append",
                    idempotencyKey: idemKey,
                    requestDigest: sha256Hex(JSON.stringify(body)),
                },
                async (tx) => {
                    const inst = await appendOperationInstruction(tx, {
                        workspaceId: ctx.workspaceId,
                        projectPublicId: request.params.projectId,
                        operationPublicId: request.params.operationId,
                        ...body,
                    });
                    return { statusCode: 201, payload: { data: inst } };
                },
            );
            return reply.code(outcome.statusCode).send(outcome.payload);
        },
    );
}

function registerInteractionRoute(app: AppServer, deps: ApiDependencies): void {
    app.post<{ Params: { projectId: string; operationId: string; interactionId: string } }>(
        "/api/v1/projects/:projectId/operations/:operationId/interactions/:interactionId/respond",
        async (request) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            requireIdempotencyKey(request);
            const body = respondInteractionRequestSchema.parse(request.body);
            const resolved = await respondToOperationInteraction(deps.db, {
                workspaceId: ctx.workspaceId,
                userId: ctx.userId,
                projectPublicId: request.params.projectId,
                operationPublicId: request.params.operationId,
                interactionPublicId: request.params.interactionId,
                decision: body.decision,
                payload: body.payload,
            });
            return { data: resolved };
        },
    );
}

function registerProjectSubmit(app: AppServer, deps: ApiDependencies): void {
    app.post("/api/v1/projects/submit", async (request, reply) => {
        assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
        const ctx = await requireSession(request, deps);
        await enforceRateLimit(
            reply,
            deps.rateLimiter,
            `submit:${ctx.workspacePublicId}`,
            deps.env.AB_RATE_LIMIT_SUBMIT_PER_MIN,
            60_000,
        );
        const idemKey = requireIdempotencyKey(request);
        const body = submitProjectRequestSchema.parse(request.body);
        const outcome = await runWithIdempotency(
            deps.db,
            {
                actorScope: `ws:${ctx.workspacePublicId}`,
                operationType: "first_submit",
                idempotencyKey: idemKey,
                requestDigest: sha256Hex(JSON.stringify(body)),
            },
            async (tx) => {
                const created = await createFirstProjectSubmission(tx, {
                    workspaceId: ctx.workspaceId,
                    userId: ctx.userId,
                    prompt: body.prompt,
                    mode: body.mode,
                    assets: body.assets,
                });
                return { statusCode: 201, payload: { data: created } };
            },
        );
        return reply.code(outcome.statusCode).send(outcome.payload);
    });
}

export function registerOperationRoutes(app: AppServer, deps: ApiDependencies): void {
    registerProjectSubmit(app, deps);
    app.get<{ Params: { projectId: string } }>(
        "/api/v1/projects/:projectId/operations",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const list = await listProjectOperations(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
            );
            return { data: list };
        },
    );

    registerControlEndpoints(app, deps);
    registerInstructionRoute(app, deps);
    registerInteractionRoute(app, deps);
    registerScreenshotConfirmRoute(app, deps);
}
