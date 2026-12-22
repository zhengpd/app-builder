import type { IncomingMessage, ServerResponse } from "node:http";
import Fastify, { type FastifyInstance, type RawServerDefault } from "fastify";
import { nanoid } from "nanoid";
import {
    createErrorEnvelope,
    healthLiveSchema,
    healthReadySchema,
    type ServiceName,
} from "@app-builder/contracts";
import type { Logger } from "pino";
import { evaluateReadiness } from "../domains/health/evaluate-readiness.js";
import type { ReadinessProbe } from "../infrastructure/readiness.js";

export type AppServer = FastifyInstance<RawServerDefault, IncomingMessage, ServerResponse, Logger>;

export interface HealthServerOptions {
    service: ServiceName;
    logger: Logger;
    probes: readonly ReadinessProbe[];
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

    app.setErrorHandler((error, request, reply) => {
        request.log.error({ err: error, trace_id: request.id }, "unhandled_request_error");
        const envelope = createErrorEnvelope({
            code: "INTERNAL_ERROR",
            message: "Unexpected internal error",
            traceId: request.id,
            retryable: false,
        });
        reply.code(500).send(envelope);
    });

    return app;
}
