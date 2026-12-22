import {
    createConversationRequestSchema,
    createMessageRequestSchema,
    operationStepsRequestQuerySchema,
    patchConversationRequestSchema,
    retryOperationRequestSchema,
} from "@app-builder/contracts";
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
    createConversation,
    listConversations,
    listMessages,
    patchConversation,
} from "../../domains/conversations/conversation-service.js";
import { createFollowUpMessage } from "../../domains/conversations/message-service.js";
import {
    getOperationDetail,
    getOperationSteps,
    retryOperation,
    revalidateInteraction,
} from "../../domains/operations/operation-query-service.js";
import {
    getProjectArtifact,
    listProjectPlans,
} from "../../domains/projects/project-content-service.js";

const messagesQuerySchema = z.object({
    cursor: z.string().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
});

type ProjectParams = { projectId: string };
type ConversationParams = ProjectParams & { conversationId: string };
type OperationParams = ProjectParams & { operationId: string };

function registerConversationCreate(app: AppServer, deps: ApiDependencies): void {
    app.post<{ Params: ProjectParams }>(
        "/api/v1/projects/:projectId/conversations",
        async (request, reply) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const idemKey = requireIdempotencyKey(request);
            const body = createConversationRequestSchema.parse(request.body ?? {});
            const outcome = await runWithIdempotency(
                deps.db,
                {
                    actorScope: `ws:${ctx.workspacePublicId}`,
                    operationType: "conversation_create",
                    idempotencyKey: idemKey,
                    requestDigest: sha256Hex(JSON.stringify(body)),
                },
                async (tx) => {
                    const created = await createConversation(
                        tx,
                        ctx.workspaceId,
                        ctx.userId,
                        request.params.projectId,
                        body.title,
                    );
                    return { statusCode: 201, payload: { data: created } };
                },
            );
            return reply.code(outcome.statusCode).send(outcome.payload);
        },
    );
}

function registerConversationCrud(app: AppServer, deps: ApiDependencies): void {
    app.get<{ Params: ProjectParams }>(
        "/api/v1/projects/:projectId/conversations",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const items = await listConversations(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
            );
            return { data: items };
        },
    );

    app.patch<{ Params: ConversationParams }>(
        "/api/v1/projects/:projectId/conversations/:conversationId",
        async (request) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const body = patchConversationRequestSchema.parse(request.body ?? {});
            const updated = await patchConversation(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
                request.params.conversationId,
                body,
            );
            return { data: updated };
        },
    );
}

function registerMessageRoutes(app: AppServer, deps: ApiDependencies): void {
    app.get<{ Params: ConversationParams; Querystring: { cursor?: string; limit?: string } }>(
        "/api/v1/projects/:projectId/conversations/:conversationId/messages",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const query = messagesQuerySchema.parse(request.query ?? {});
            const result = await listMessages(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
                request.params.conversationId,
                query,
            );
            return { data: result.items, meta: { nextCursor: result.nextCursor } };
        },
    );

    app.post<{ Params: ConversationParams }>(
        "/api/v1/projects/:projectId/conversations/:conversationId/messages",
        async (request, reply) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const idemKey = requireIdempotencyKey(request);
            const body = createMessageRequestSchema.parse(request.body);
            const outcome = await runWithIdempotency(
                deps.db,
                {
                    actorScope: `ws:${ctx.workspacePublicId}`,
                    operationType: "message_create",
                    idempotencyKey: idemKey,
                    requestDigest: sha256Hex(JSON.stringify(body)),
                },
                async (tx) => {
                    const created = await createFollowUpMessage(tx, {
                        workspaceId: ctx.workspaceId,
                        userId: ctx.userId,
                        projectPublicId: request.params.projectId,
                        conversationPublicId: request.params.conversationId,
                        body,
                    });
                    return { statusCode: 202, payload: { data: created } };
                },
            );
            return reply.code(outcome.statusCode).send(outcome.payload);
        },
    );
}

function registerOperationReadRoutes(app: AppServer, deps: ApiDependencies): void {
    app.get<{ Params: OperationParams }>(
        "/api/v1/projects/:projectId/operations/:operationId",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const result = await getOperationDetail(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
                request.params.operationId,
            );
            return { data: result };
        },
    );

    app.get<{ Params: OperationParams; Querystring: { role?: string } }>(
        "/api/v1/projects/:projectId/operations/:operationId/steps",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const query = operationStepsRequestQuerySchema.parse(request.query ?? {});
            const result = await getOperationSteps(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
                request.params.operationId,
                query.role,
            );
            return { data: result };
        },
    );
}

function registerOperationRetryRoute(app: AppServer, deps: ApiDependencies): void {
    app.post<{ Params: OperationParams }>(
        "/api/v1/projects/:projectId/operations/:operationId/retry",
        async (request, reply) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const idemKey = requireIdempotencyKey(request);
            const body = retryOperationRequestSchema.parse(request.body ?? {});
            const outcome = await runWithIdempotency(
                deps.db,
                {
                    actorScope: `ws:${ctx.workspacePublicId}`,
                    operationType: "operation_retry",
                    idempotencyKey: idemKey,
                    requestDigest: sha256Hex(JSON.stringify(body)),
                },
                async (tx) => {
                    const created = await retryOperation(tx, {
                        workspaceId: ctx.workspaceId,
                        userId: ctx.userId,
                        projectPublicId: request.params.projectId,
                        operationPublicId: request.params.operationId,
                        expectedCurrentVersionId: body.expectedCurrentVersionId,
                    });
                    return { statusCode: 202, payload: { data: created } };
                },
            );
            return reply.code(outcome.statusCode).send(outcome.payload);
        },
    );
}

function registerInteractionRevalidateRoute(app: AppServer, deps: ApiDependencies): void {
    const paths = [
        "/api/v1/projects/:projectId/interactions/:interactionId/revalidate",
        "/api/v1/projects/:projectId/operations/:operationId/interactions/:interactionId/revalidate",
    ];
    for (const path of paths) {
        app.post<{ Params: { projectId: string; interactionId: string; operationId?: string } }>(
            path,
            async (request, reply) => {
                assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
                const ctx = await requireSession(request, deps);
                const idemKey = requireIdempotencyKey(request);
                const outcome = await runWithIdempotency(
                    deps.db,
                    {
                        actorScope: `ws:${ctx.workspacePublicId}`,
                        operationType: "interaction_revalidate",
                        idempotencyKey: idemKey,
                        requestDigest: sha256Hex(
                            request.params.operationId
                                ? JSON.stringify([
                                      request.params.operationId,
                                      request.params.interactionId,
                                  ])
                                : request.params.interactionId,
                        ),
                    },
                    async (tx) => {
                        const fresh = await revalidateInteraction(tx, {
                            workspaceId: ctx.workspaceId,
                            userId: ctx.userId,
                            projectPublicId: request.params.projectId,
                            interactionPublicId: request.params.interactionId,
                            operationPublicId: request.params.operationId,
                        });
                        return { statusCode: 201, payload: { data: fresh } };
                    },
                );
                return reply.code(outcome.statusCode).send(outcome.payload);
            },
        );
    }
}

export function registerConversationRoutes(app: AppServer, deps: ApiDependencies): void {
    registerConversationCreate(app, deps);
    registerConversationCrud(app, deps);
    registerMessageRoutes(app, deps);
    registerOperationReadRoutes(app, deps);
    registerOperationRetryRoute(app, deps);
    registerInteractionRevalidateRoute(app, deps);

    app.get<{ Params: ProjectParams }>("/api/v1/projects/:projectId/plans", async (request) => {
        const ctx = await requireSession(request, deps);
        const items = await listProjectPlans(deps.db, ctx.workspaceId, request.params.projectId);
        return { data: items };
    });

    app.get<{ Params: { projectId: string; artifactId: string } }>(
        "/api/v1/projects/:projectId/artifacts/:artifactId",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const result = await getProjectArtifact(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
                request.params.artifactId,
            );
            return { data: result };
        },
    );
}
