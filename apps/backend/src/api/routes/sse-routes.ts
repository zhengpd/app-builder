import { and, asc, desc, eq, gt } from "drizzle-orm";
import { Redis } from "ioredis";
import { formatEventCursor, parseEventCursor } from "@app-builder/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppServer } from "../create-base-server.js";
import { requireSession, type ApiDependencies } from "../http-helpers.js";
import { getOwnedProject } from "../../domains/projects/project-service.js";
import { operationEvents, projectOperations } from "../../infrastructure/db/schema/index.js";
import { getProjectEventsChannel } from "../../infrastructure/queue/outbox-dispatcher.js";

const HEARTBEAT_INTERVAL_MS = 15_000;

const SSE_HEADERS = {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
} as const;

interface UserVisibleEventRow {
    id: bigint;
    operationPublicId: string;
    sequence: bigint;
    eventType: string;
    payload: unknown;
    createdAt: Date;
}

function formatSseFrame(id: string, event: string, data: unknown): string {
    return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function formatHeartbeatFrame(): string {
    const now = new Date().toISOString();
    return formatSseFrame("heartbeat", "stream.heartbeat", {
        type: "stream.heartbeat",
        protocolVersion: 1,
        timestamp: now,
        serverTime: now,
    });
}

function formatEventRow(row: UserVisibleEventRow): string {
    const cursor = formatEventCursor(row.operationPublicId, row.sequence);
    const body =
        row.payload && typeof row.payload === "object"
            ? (row.payload as Record<string, unknown>)
            : {};
    const envelope = {
        operationId: row.operationPublicId,
        ...body,
        type: row.eventType,
        protocolVersion: 1,
        eventCursor: cursor,
        timestamp:
            typeof body.timestamp === "string" ? body.timestamp : row.createdAt.toISOString(),
    };
    return formatSseFrame(cursor, row.eventType, envelope);
}

function shouldStreamSse(accept: string | undefined, once: string | undefined): boolean {
    return typeof accept === "string" && accept.includes("text/event-stream") && once !== "1";
}

async function queryUserVisibleEvents(
    deps: ApiDependencies,
    projectId: bigint,
    filter: { afterSeq?: bigint; afterRowId?: bigint },
): Promise<UserVisibleEventRow[]> {
    return deps.db
        .select({
            id: operationEvents.id,
            operationPublicId: projectOperations.publicId,
            sequence: operationEvents.sequence,
            eventType: operationEvents.eventType,
            payload: operationEvents.payload,
            createdAt: operationEvents.createdAt,
        })
        .from(operationEvents)
        .innerJoin(projectOperations, eq(projectOperations.id, operationEvents.operationId))
        .where(
            and(
                eq(operationEvents.projectId, projectId),
                eq(operationEvents.visibility, "user"),
                ...(filter.afterSeq !== undefined
                    ? [gt(operationEvents.sequence, filter.afterSeq)]
                    : []),
                ...(filter.afterRowId !== undefined
                    ? [gt(operationEvents.id, filter.afterRowId)]
                    : []),
            ),
        )
        .orderBy(asc(operationEvents.id))
        .limit(200);
}

async function queryLatestEventRowId(deps: ApiDependencies, projectId: bigint): Promise<bigint> {
    const [latest] = await deps.db
        .select({ id: operationEvents.id })
        .from(operationEvents)
        .where(
            and(eq(operationEvents.projectId, projectId), eq(operationEvents.visibility, "user")),
        )
        .orderBy(desc(operationEvents.id))
        .limit(1);
    return latest?.id ?? 0n;
}

function createStreamFlusher(
    deps: ApiDependencies,
    projectId: bigint,
    writeFrame: (frame: string) => void,
    isClosed: () => boolean,
    log: FastifyRequest["log"],
) {
    let lastRowId = 0n;
    let flushing = false;
    let pending = false;

    const flush = async (): Promise<void> => {
        if (isClosed()) {
            return;
        }
        if (flushing) {
            pending = true;
            return;
        }
        flushing = true;
        try {
            const rows = await queryUserVisibleEvents(deps, projectId, { afterRowId: lastRowId });
            for (const row of rows) {
                lastRowId = row.id;
                writeFrame(formatEventRow(row));
            }
        } catch (err) {
            log.warn({ err, project_id: projectId.toString() }, "sse_flush_failed");
        } finally {
            flushing = false;
            if (pending && !isClosed()) {
                pending = false;
                void flush();
            }
        }
    };

    return {
        setLastRowId(id: bigint) {
            lastRowId = id;
        },
        flush,
    };
}

function attachSseLifecycle(request: FastifyRequest, reply: FastifyReply, redisUrl: string) {
    let closed = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    const subscriber = new Redis(redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: false });
    subscriber.on("error", (err) => {
        request.log.warn({ err }, "sse_redis_subscriber_error");
    });

    const writeFrame = (frame: string): void => {
        if (!closed && !reply.raw.writableEnded && !reply.raw.destroyed) {
            reply.raw.write(frame);
        }
    };
    const cleanup = (): void => {
        if (closed) {
            return;
        }
        closed = true;
        request.raw.off("aborted", cleanup);
        reply.raw.off("close", cleanup);
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
        subscriber.disconnect();
    };
    reply.raw.on("close", cleanup);
    request.raw.on("aborted", cleanup);

    return {
        subscriber,
        writeFrame,
        cleanup,
        isClosed: () => closed,
        startHeartbeat: () => {
            if (closed) return;
            heartbeatTimer = setInterval(() => {
                writeFrame(formatHeartbeatFrame());
            }, HEARTBEAT_INTERVAL_MS);
            heartbeatTimer.unref();
        },
    };
}

function formatMediaJobSseFrame(rawMessage: string): string | null {
    try {
        const parsed = JSON.parse(rawMessage) as {
            eventType?: string;
            data?: Record<string, unknown>;
        };
        if (parsed.eventType !== "media_job.updated" || !parsed.data) return null;
        const ts =
            typeof parsed.data.timestamp === "string"
                ? parsed.data.timestamp
                : new Date().toISOString();
        const envelope = {
            ...parsed.data,
            type: "media_job.updated",
            protocolVersion: 1,
            timestamp: ts,
        };
        // Omit `id:` so media_job frames never overwrite Last-Event-ID for operation_events cursors.
        return `event: media_job.updated\ndata: ${JSON.stringify(envelope)}\n\n`;
    } catch {
        return null;
    }
}

async function handleLiveSseStream(
    request: FastifyRequest,
    reply: FastifyReply,
    deps: ApiDependencies,
    project: { id: bigint; publicId: string },
    afterSeq?: bigint,
): Promise<void> {
    reply.hijack();
    reply.raw.writeHead(200, SSE_HEADERS);

    const stream = attachSseLifecycle(request, reply, deps.env.REDIS_URL);
    const flusher = createStreamFlusher(
        deps,
        project.id,
        stream.writeFrame,
        stream.isClosed,
        request.log,
    );
    try {
        const rows = await queryUserVisibleEvents(deps, project.id, { afterSeq });
        for (const row of rows) {
            stream.writeFrame(formatEventRow(row));
        }
        const lastRow = rows[rows.length - 1];
        flusher.setLastRowId(lastRow ? lastRow.id : await queryLatestEventRowId(deps, project.id));
        stream.writeFrame(formatHeartbeatFrame());
        if (stream.isClosed()) return;

        stream.subscriber.on("message", (_channel, rawMessage) => {
            const mediaFrame = formatMediaJobSseFrame(rawMessage);
            if (mediaFrame) {
                stream.writeFrame(mediaFrame);
                return;
            }
            void flusher.flush();
        });
        await stream.subscriber.subscribe(getProjectEventsChannel(project.publicId));
        if (stream.isClosed()) return;
        void flusher.flush();
        stream.startHeartbeat();
    } catch (err) {
        request.log.warn({ err }, "sse_stream_error");
        stream.cleanup();
        if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
    }
}

export function registerSseRoutes(app: AppServer, deps: ApiDependencies): void {
    app.get<{ Params: { projectId: string }; Querystring: { after?: string; once?: string } }>(
        "/api/v1/projects/:projectId/events",
        async (request, reply) => {
            const ctx = await requireSession(request, deps);
            const project = await getOwnedProject(
                deps.db,
                ctx.workspaceId,
                request.params.projectId,
            );
            const rawCursor = request.headers["last-event-id"] ?? request.query.after;
            const parsed = typeof rawCursor === "string" ? parseEventCursor(rawCursor) : null;

            if (shouldStreamSse(request.headers.accept, request.query.once)) {
                await handleLiveSseStream(request, reply, deps, project, parsed?.sequence);
                return;
            }

            const rows = await queryUserVisibleEvents(deps, project.id, {
                afterSeq: parsed?.sequence,
            });
            const chunks = rows.map(formatEventRow);
            chunks.push(formatHeartbeatFrame());
            reply.header("Content-Type", SSE_HEADERS["Content-Type"]);
            reply.header("Cache-Control", SSE_HEADERS["Cache-Control"]);
            reply.header("Connection", SSE_HEADERS.Connection);
            return reply.send(chunks.join(""));
        },
    );
}
