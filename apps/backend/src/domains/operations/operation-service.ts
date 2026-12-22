import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { SubmitMode } from "@app-builder/contracts";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    agentRuns,
    agentTasks,
    assets,
    conversations,
    messageAssets,
    messages,
    operationEvents,
    outboxEvents,
    projectOperations,
    projectRepositories,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { AppError } from "../errors.js";

export interface FirstSubmitInput {
    workspaceId: bigint;
    userId: bigint;
    prompt: string;
    mode: SubmitMode;
    assets: ReadonlyArray<{
        assetId: string;
        usageKind: string;
        selectionMeta?: Record<string, unknown>;
    }>;
}

export async function appendOperationEvent(
    tx: DatabaseTransaction,
    input: {
        projectId: bigint;
        projectPublicId: string;
        operationId: bigint;
        operationPublicId: string;
        eventType: string;
        visibility: "user" | "internal";
        payload: Record<string, unknown>;
    },
): Promise<bigint> {
    const [updatedOp] = await tx
        .update(projectOperations)
        .set({ nextEventSequence: sql`${projectOperations.nextEventSequence} + 1` })
        .where(eq(projectOperations.id, input.operationId))
        .returning({ nextSeq: projectOperations.nextEventSequence });

    const sequence = updatedOp!.nextSeq - 1n;
    await tx.insert(operationEvents).values({
        projectId: input.projectId,
        operationId: input.operationId,
        sequence,
        eventType: input.eventType,
        visibility: input.visibility,
        payload: input.payload,
    });

    if (input.visibility === "user") {
        await tx.insert(outboxEvents).values({
            eventId: nanoid(24),
            aggregateType: "project_operation",
            aggregateId: input.operationId,
            topic: "pubsub:operation-events",
            eventType: input.eventType,
            payload: {
                projectPublicId: input.projectPublicId,
                operationPublicId: input.operationPublicId,
                sequence: Number(sequence),
                eventType: input.eventType,
                data: input.payload,
            },
        });
    }
    return sequence;
}

async function bindSubmittedAssets(
    tx: DatabaseTransaction,
    workspaceId: bigint,
    projectId: bigint,
    messageId: bigint,
    submitted: FirstSubmitInput["assets"],
): Promise<void> {
    if (submitted.length === 0) {
        return;
    }
    const rows = await tx
        .select()
        .from(assets)
        .where(
            and(
                eq(assets.workspaceId, workspaceId),
                inArray(
                    assets.publicId,
                    submitted.map((a) => a.assetId),
                ),
            ),
        );
    const byPubId = new Map(rows.map((r) => [r.publicId, r]));

    for (let i = 0; i < submitted.length; i += 1) {
        const item = submitted[i]!;
        const asset = byPubId.get(item.assetId);
        if (!asset) {
            throw new AppError({
                statusCode: 404,
                code: "NOT_FOUND",
                message: `Asset ${item.assetId} not found`,
            });
        }
        await tx
            .update(assets)
            .set({ projectId, updatedAt: new Date() })
            .where(eq(assets.id, asset.id));
        await tx.insert(messageAssets).values({
            messageId,
            assetId: asset.id,
            usageKind: item.usageKind,
            sortOrder: i,
            selectionMeta: item.selectionMeta ?? null,
        });
    }
}

async function enqueueInitialRunTask(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: typeof projectOperations.$inferSelect,
    mode: SubmitMode,
    prompt: string,
): Promise<void> {
    await tx.insert(agentTasks).values({
        publicId: nanoid(21),
        projectId: project.id,
        runId: op.id,
        role: "product_manager",
        kind: mode === "plan" ? "plan" : "analyze",
        title: "Analyze user requirements",
        goal: prompt.slice(0, 500),
        status: "ready",
        inputRevision: 1,
    });
    await appendOperationEvent(tx, {
        projectId: project.id,
        projectPublicId: project.publicId,
        operationId: op.id,
        operationPublicId: op.publicId,
        eventType: "operation.status_changed",
        visibility: "user",
        payload: { operationId: op.publicId, kind: op.kind, status: op.status, phase: op.phase },
    });
    await tx.insert(outboxEvents).values({
        eventId: nanoid(24),
        aggregateType: "project_operation",
        aggregateId: op.id,
        topic: "queue:agent-execution",
        eventType: "operation.queued",
        payload: { projectPublicId: project.publicId, operationPublicId: op.publicId },
    });
}

async function seedProjectConversation(tx: DatabaseTransaction, input: FirstSubmitInput) {
    const title = input.prompt.trim().slice(0, 60) || "Untitled App";
    const [project] = await tx
        .insert(projects)
        .values({
            publicId: nanoid(21),
            workspaceId: input.workspaceId,
            createdByUserId: input.userId,
            name: title,
        })
        .returning();
    await tx
        .insert(projectRepositories)
        .values({ projectId: project!.id, repositoryKey: `repo-${nanoid(16)}` });
    const [conv] = await tx
        .insert(conversations)
        .values({
            publicId: nanoid(21),
            projectId: project!.id,
            createdByUserId: input.userId,
            title,
            nextMessageSequence: 2n,
            lastMessageAt: new Date(),
        })
        .returning();
    const [msg] = await tx
        .insert(messages)
        .values({
            publicId: nanoid(21),
            projectId: project!.id,
            conversationId: conv!.id,
            sequence: 1n,
            role: "user",
            type: "chat",
            content: input.prompt,
        })
        .returning();
    return { project: project!, conversationId: conv!.id, messageId: msg!.id };
}

export async function createFirstProjectSubmission(
    tx: DatabaseTransaction,
    input: FirstSubmitInput,
) {
    const seeded = await seedProjectConversation(tx, input);
    await bindSubmittedAssets(
        tx,
        input.workspaceId,
        seeded.project.id,
        seeded.messageId,
        input.assets,
    );
    const [op] = await tx
        .insert(projectOperations)
        .values({
            publicId: nanoid(21),
            projectId: seeded.project.id,
            initiatedByUserId: input.userId,
            kind: input.mode,
            status: "queued",
            phase: "analyzing",
        })
        .returning();
    await tx.update(messages).set({ operationId: op!.id }).where(eq(messages.id, seeded.messageId));
    await tx.insert(agentRuns).values({
        operationId: op!.id,
        projectId: seeded.project.id,
        conversationId: seeded.conversationId,
        inputMessageId: seeded.messageId,
        orchestratorVersion: "v1",
        runtimeVersion: "v1",
    });
    await enqueueInitialRunTask(tx, seeded.project, op!, input.mode, input.prompt);
    return { projectId: seeded.project.publicId, operationId: op!.publicId, status: op!.status };
}

export async function listProjectOperations(
    db: AppDatabase,
    workspaceId: bigint,
    projectPublicId: string,
) {
    const [project] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const rows = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.projectId, project.id))
        .orderBy(desc(projectOperations.createdAt), desc(projectOperations.id))
        .limit(50);
    return rows.map((op) => ({
        id: op.publicId,
        kind: op.kind,
        status: op.status,
        phase: op.phase,
        inputRevision: op.inputRevision,
        errorCode: op.errorCode,
        startedAt: op.startedAt?.toISOString() ?? null,
        finishedAt: op.finishedAt?.toISOString() ?? null,
        createdAt: op.createdAt.toISOString(),
    }));
}
