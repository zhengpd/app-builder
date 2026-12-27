import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
    formatEventCursor,
    type OperationPhase,
    type OperationStatus,
} from "@app-builder/contracts";
import type { DatabaseExecutor } from "../../infrastructure/db/tx.js";
import {
    agentRuns,
    conversations,
    deliveryCandidates,
    operationEvents,
    operationInteractions,
    projectOperations,
    projects,
    projectVersions,
} from "../../infrastructure/db/schema/index.js";
import { AppError } from "../errors.js";

export type OperationRow = typeof projectOperations.$inferSelect;

export async function getOwnedOperation(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    operationPublicId: string,
): Promise<{ project: typeof projects.$inferSelect; op: OperationRow }> {
    const [project] = await db
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(
            and(
                eq(projectOperations.projectId, project.id),
                eq(projectOperations.publicId, operationPublicId),
            ),
        )
        .limit(1);
    if (!op) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Operation not found" });
    }
    return { project, op };
}

export async function publicVersionId(
    db: DatabaseExecutor,
    versionId: bigint | null,
): Promise<string | null> {
    if (!versionId) {
        return null;
    }
    const [ver] = await db
        .select({ publicId: projectVersions.publicId })
        .from(projectVersions)
        .where(eq(projectVersions.id, versionId))
        .limit(1);
    return ver?.publicId ?? null;
}

async function listUnresolvedInteractions(db: DatabaseExecutor, operation: OperationRow) {
    const rows = await db
        .select()
        .from(operationInteractions)
        .where(
            and(
                eq(operationInteractions.operationId, operation.id),
                inArray(operationInteractions.status, ["pending", "expired", "superseded"]),
            ),
        )
        .orderBy(asc(operationInteractions.id));
    const publishedEvents = await db
        .select({ payload: operationEvents.payload })
        .from(operationEvents)
        .where(
            and(
                eq(operationEvents.operationId, operation.id),
                eq(operationEvents.eventType, "interaction.requested"),
            ),
        );
    const publishedIds = new Set(
        publishedEvents
            .map((event) => (event.payload as { interactionId?: unknown })?.interactionId)
            .filter(Boolean),
    );
    const now = Date.now();
    return rows
        .filter((row) => publishedIds.has(row.publicId))
        .map((row) => ({
            id: row.publicId,
            operationId: operation.publicId,
            kind: row.kind,
            blockingScope: row.blockingScope,
            status:
                row.status === "pending" && row.expiresAt && row.expiresAt.getTime() <= now
                    ? "expired"
                    : row.status,
            promptPayload: row.promptPayload,
            expiresAt: row.expiresAt?.toISOString() ?? null,
            resolvedAt: row.resolvedAt?.toISOString() ?? null,
        }));
}

async function operationConversationId(db: DatabaseExecutor, operationId: bigint) {
    const [row] = await db
        .select({ id: conversations.publicId })
        .from(agentRuns)
        .innerJoin(conversations, eq(conversations.id, agentRuns.conversationId))
        .where(eq(agentRuns.operationId, operationId))
        .limit(1);
    return row?.id ?? null;
}

async function latestUserEventCursor(db: DatabaseExecutor, op: OperationRow) {
    const [latest] = await db
        .select({ sequence: operationEvents.sequence })
        .from(operationEvents)
        .where(and(eq(operationEvents.operationId, op.id), eq(operationEvents.visibility, "user")))
        .orderBy(desc(operationEvents.sequence))
        .limit(1);
    return latest ? formatEventCursor(op.publicId, latest.sequence) : null;
}

export async function getOperationDetail(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    operationPublicId: string,
) {
    const { op } = await getOwnedOperation(db, workspaceId, projectPublicId, operationPublicId);
    const interactions = await listUnresolvedInteractions(db, op);
    const conversationId = await operationConversationId(db, op.id);
    const [candidate] = await db
        .select({ publicId: deliveryCandidates.publicId, commitOid: deliveryCandidates.commitOid })
        .from(deliveryCandidates)
        .where(eq(deliveryCandidates.operationId, op.id))
        .orderBy(desc(deliveryCandidates.id))
        .limit(1);
    const retryOf = op.retryOfOperationId
        ? ((
              await db
                  .select({ publicId: projectOperations.publicId })
                  .from(projectOperations)
                  .where(eq(projectOperations.id, op.retryOfOperationId))
                  .limit(1)
          )[0]?.publicId ?? null)
        : null;
    return {
        id: op.publicId,
        kind: op.kind as "plan" | "build" | "restore",
        status: op.status as OperationStatus,
        phase: (op.phase ?? null) as OperationPhase | null,
        inputRevision: op.inputRevision,
        errorCode: op.errorCode,
        startedAt: op.startedAt?.toISOString() ?? null,
        finishedAt: op.finishedAt?.toISOString() ?? null,
        createdAt: op.createdAt.toISOString(),
        baseVersionId: await publicVersionId(db, op.baseVersionId),
        expectedCurrentVersionId: await publicVersionId(db, op.expectedCurrentVersionId),
        retryOfOperationId: retryOf,
        detailPurged: op.detailPurgedAt !== null,
        pendingInteractionIds: interactions
            .filter((item) => item.status === "pending")
            .map((item) => item.id),
        interactions,
        conversationId,
        latestCandidateId: candidate?.publicId ?? null,
        latestCandidateTreeAvailable: candidate ? candidate.commitOid !== "uncommitted" : false,
        eventCursor: await latestUserEventCursor(db, op),
    };
}
