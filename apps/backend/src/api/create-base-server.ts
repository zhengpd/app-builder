import type { IncomingMessage, ServerResponse } from "node:http";
import Fastify, {
    type FastifyInstance,
    type FastifyReply,
    type FastifyRequest,
    type RawServerDefault,
} from "fastify";
import { nanoid } from "nanoid";
import { ZodError } from "zod";
import {
    createErrorEnvelope,
    healthLiveSchema,
    healthReadySchema,
    type ServiceName,
} from "@app-builder/contracts";
import type { Logger } from "pino";
import { AppError } from "../domains/errors.js";
import { evaluateReadiness } from "../domains/health/evaluate-readiness.js";
import type { ReadinessProbe } from "../infrastructure/readiness.js";

export type AppServer = FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse, Logger>;

export interface HealthServerOptions {
    service: ServiceName;
    logger: Logger;
    probes: readonly ReadinessProbe[];
}

function handleServerError(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
    if (error instanceof AppError) {
        const envelope = createErrorEnvelope({
            code: error.code,
            message: error.message,
            traceId: request.id,
            retryable: error.retryable,
            retryAfterMs: error.retryAfterMs,
            details: error.details,
        });
        reply.code(error.statusCode).send(envelope);
        return;
    }
    if (error instanceof ZodError) {
        const envelope = createErrorEnvelope({
            code: "VALIDATION_ERROR",
            message: "Request validation failed",
            traceId: request.id,
            retryable: false,
            details: { issues: error.issues },
        });
        reply.code(400).send(envelope);
        return;
    }
    request.log.error({ err: error, trace_id: request.id }, "unhandled_request_error");
    const envelope = createErrorEnvelope({
        code: "INTERNAL_ERROR",
        message: "Unexpected internal error",
        traceId: request.id,
        retryable: false,
    });
    reply.code(500).send(envelope);
}

export function createBaseServer(options: HealthServerOptions): AppServer {
    const startedAt = Date.now();
    const app = Fastify({
        loggerInstance: options.logger,
        genReqId: () => nanoid(16),
    });

    app.get("/health/live", async () => {
        return healthLiveSchema.parse({
            status: "ok",
            service: options.service,
            uptimeMs: Math.max(0, Date.now() - startedAt),
        });
    });

    app.get("/health/ready", async (_request, reply) => {
        const results = await Promise.all(options.probes.map((probe) => probe()));
        const payload = healthReadySchema.parse(evaluateReadiness(options.service, results));
        reply.code(payload.status === "ok" ? 200 : 503);
        return payload;
    });

    app.setErrorHandler(handleServerError);
    return app;
}
