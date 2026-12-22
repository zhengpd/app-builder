import { and, asc, eq, gt } from "drizzle-orm";
import { formatEventCursor, parseEventCursor } from "@app-builder/contracts";
import type { AppServer } from "../create-base-server.js";
import { requireSession, type ApiDependencies } from "../http-helpers.js";
import { getOwnedProject } from "../../domains/projects/project-service.js";
import { operationEvents, projectOperations } from "../../infrastructure/db/schema/index.js";

function formatSseFrame(id: string, event: string, data: unknown): string {
    return `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function queryUserVisibleEvents(deps: ApiDependencies, projectId: bigint, afterSeq?: bigint) {
    return deps.db
        .select({
            operationPublicId: projectOperations.publicId,
            sequence: operationEvents.sequence,
            eventType: operationEvents.eventType,
            payload: operationEvents.payload,
        })
        .from(operationEvents)
        .innerJoin(projectOperations, eq(projectOperations.id, operationEvents.operationId))
        .where(
            and(
                eq(operationEvents.projectId, projectId),
                eq(operationEvents.visibility, "user"),
                ...(afterSeq !== undefined ? [gt(operationEvents.sequence, afterSeq)] : []),
            ),
        )
        .orderBy(asc(operationEvents.id))
        .limit(200);
}

export function registerSseRoutes(app: AppServer, deps: ApiDependencies): void {
    app.get<{ Params: { projectId: string }; Querystring: { after?: string } }>(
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
            const rows = await queryUserVisibleEvents(deps, project.id, parsed?.sequence);
            const chunks = rows.map((row) =>
                formatSseFrame(
                    formatEventCursor(row.operationPublicId, row.sequence),
                    row.eventType,
                    row.payload,
                ),
            );
            chunks.push(
                formatSseFrame("heartbeat", "stream.heartbeat", {
                    serverTime: new Date().toISOString(),
                }),
            );
            reply.header("Content-Type", "text/event-stream; charset=utf-8");
            reply.header("Cache-Control", "no-cache, no-transform");
            reply.header("Connection", "keep-alive");
            return reply.send(chunks.join(""));
        },
    );
}
