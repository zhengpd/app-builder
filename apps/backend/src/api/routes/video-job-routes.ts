import { createVideoJobRequestSchema } from "@app-builder/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { nanoid } from "nanoid";
import type { AppServer } from "../create-base-server.js";
import {
    assertCsrfOrigin,
    enforceRateLimit,
    requireSession,
    type ApiDependencies,
} from "../http-helpers.js";
import {
    cancelVideoGenerationJob,
    createVideoGenerationJob,
    getVideoGenerationJob,
    listProjectVideoJobs,
} from "../../domains/media/video-job-service.js";

function resolveIdempotencyKey(
    headerValue: string | string[] | undefined,
    fallback?: string,
): string {
    if (typeof headerValue === "string" && headerValue.trim().length > 0) {
        return headerValue.trim().slice(0, 128);
    }
    if (fallback && fallback.trim().length > 0) return fallback.trim().slice(0, 128);
    return `video-${nanoid(20)}`;
}

async function handleCreateVideoJob(
    deps: ApiDependencies,
    request: FastifyRequest<{ Params: { projectId: string; conversationId: string } }>,
    reply: FastifyReply,
) {
    assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
    const ctx = await requireSession(request, deps);
    if (deps.rateLimiter) {
        await enforceRateLimit(
            reply,
            deps.rateLimiter,
            `video-submit:${ctx.workspacePublicId}`,
            deps.env.AB_RATE_LIMIT_SUBMIT_PER_MIN,
            60_000,
        );
    }
    const parsed = createVideoJobRequestSchema.parse(request.body);
    const idempotencyKey = resolveIdempotencyKey(
        request.headers["idempotency-key"],
        parsed.clientRequestId,
    );
    const result = await createVideoGenerationJob(deps.db, deps.env, {
        workspaceId: ctx.workspaceId,
        userId: ctx.userId,
        projectPublicId: request.params.projectId,
        conversationPublicId: request.params.conversationId,
        request: parsed,
        idempotencyKey,
    });
    return reply.code(result.replayed ? 200 : 202).send({ data: result.job });
}

export function registerVideoJobRoutes(app: AppServer, deps: ApiDependencies): void {
    app.post<{ Params: { projectId: string; conversationId: string } }>(
        "/api/v1/projects/:projectId/conversations/:conversationId/video-jobs",
        (request, reply) => handleCreateVideoJob(deps, request, reply),
    );
    app.get<{ Params: { projectId: string } }>(
        "/api/v1/projects/:projectId/video-jobs",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const jobs = await listProjectVideoJobs(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
            );
            return { data: jobs };
        },
    );
    app.get<{ Params: { projectId: string; jobId: string } }>(
        "/api/v1/projects/:projectId/video-jobs/:jobId",
        async (request) => {
            const ctx = await requireSession(request, deps);
            const job = await getVideoGenerationJob(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
                request.params.jobId,
            );
            return { data: job };
        },
    );
    app.post<{ Params: { projectId: string; jobId: string } }>(
        "/api/v1/projects/:projectId/video-jobs/:jobId/cancel",
        async (request) => {
            assertCsrfOrigin(request, deps.env.AB_APP_ORIGIN);
            const ctx = await requireSession(request, deps);
            const job = await cancelVideoGenerationJob(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
                request.params.jobId,
            );
            return { data: job };
        },
    );
}
