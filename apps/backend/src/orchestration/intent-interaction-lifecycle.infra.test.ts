import { nanoid } from "nanoid";
import { desc, eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { sseEventSchema } from "@app-builder/contracts";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    post,
    registerU0aLifecycle,
    state,
} from "../api/u0a-infra-fixtures.js";
import {
    artifacts,
    deliveryCandidates,
    operationEvents,
    operationInteractions,
    projectOperations,
    projectRepositories,
    projects,
} from "../infrastructure/db/schema/index.js";
import { loadOperationContext } from "./operation-loop.js";
import { finalizeClarificationRequest } from "./delivery-approval-helper.js";
import { persistClarificationInteraction } from "./tool-persistence.js";
import { getOperationDetail } from "../domains/operations/operation-detail-service.js";
import { revalidateInteraction } from "../domains/operations/operation-query-service.js";
import { appendOperationEvent } from "../domains/operations/operation-service.js";

registerU0aLifecycle();

async function createOp() {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const response = await post("/api/v1/projects/submit", {
        mode: "build",
        prompt: "交互发布测试",
    });
    expect(response.statusCode).toBe(201);
    const data = response.json().data as { projectId: string; operationId: string };
    const db = fx.dbClient.db;
    const [project] = await db.select().from(projects).where(eq(projects.publicId, data.projectId));
    const workerId = `worker-${nanoid(6)}`;
    const [op] = await db
        .update(projectOperations)
        .set({ status: "running", workerId, workerLeaseExpiresAt: new Date(Date.now() + 300_000) })
        .where(eq(projectOperations.publicId, data.operationId))
        .returning();
    return { ...data, op: op!, workspaceId: project!.workspaceId, db };
}

it("unpublished pending cards are hidden and superseded by an atomic published replacement", async () => {
    const { projectId, operationId, workspaceId, op, db } = await createOp();
    const unpublished = await persistClarificationInteraction(db, {
        projectId: op.projectId,
        operationId: op.id,
        question: "未发布的问题",
    });
    const detailBefore = await getOperationDetail(db, workspaceId, projectId, operationId);
    expect(detailBefore.interactions.some((row) => row.id === unpublished.interactionId)).toBe(
        false,
    );
    expect(detailBefore.pendingInteractionIds).not.toContain(unpublished.interactionId);

    const ctx = (await loadOperationContext(db, projectId, operationId))!;
    await finalizeClarificationRequest(db, ctx, { stopped: false, finalText: "请确认部署环境" });
    const detailAfter = await getOperationDetail(db, workspaceId, projectId, operationId);
    expect(detailAfter.interactions).toHaveLength(1);
    expect(detailAfter.interactions[0]?.promptPayload.question).toBe("请确认部署环境");
    const [old] = await db
        .select()
        .from(operationInteractions)
        .where(eq(operationInteractions.publicId, unpublished.interactionId));
    expect(old?.status).toBe("superseded");
});

it("Revalidate publishes a fresh current-binding card with schema-valid SSE payload", async () => {
    const { projectId, operationId, workspaceId, op, db } = await createOp();
    const ctx = (await loadOperationContext(db, projectId, operationId))!;
    await finalizeClarificationRequest(db, ctx, { stopped: false, finalText: "请选择部署区域" });
    const [old] = await db
        .select()
        .from(operationInteractions)
        .where(eq(operationInteractions.operationId, op.id));
    await db
        .update(operationInteractions)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(operationInteractions.id, old!.id));

    const fresh = await revalidateInteraction(db, {
        workspaceId: workspaceId,
        userId: op.initiatedByUserId,
        projectPublicId: projectId,
        operationPublicId: operationId,
        interactionPublicId: old!.publicId,
    });
    expect(fresh.status).toBe("pending");
    expect(fresh.id).not.toBe(old!.publicId);
    const [afterOp] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.id, op.id));
    expect(afterOp?.status).toBe("waiting_for_user");

    const [event] = await db
        .select()
        .from(operationEvents)
        .where(eq(operationEvents.operationId, op.id))
        .orderBy(desc(operationEvents.sequence))
        .limit(1);
    const payload = event!.payload as Record<string, unknown>;
    const parsed = sseEventSchema.safeParse({
        ...payload,
        type: event!.eventType,
        protocolVersion: 1,
        eventCursor: `${operationId}:${event!.sequence}`,
        timestamp: event!.createdAt.toISOString(),
    });
    expect(parsed.success).toBe(true);
    expect(payload.promptPayload).toBeDefined();
});

it("Revalidate rejects unpublished or terminal-operation cards without adding pending rows", async () => {
    const { projectId, operationId, workspaceId, op, db } = await createOp();
    const staleId = nanoid(21);
    await db.insert(operationInteractions).values({
        publicId: staleId,
        projectId: op.projectId,
        operationId: op.id,
        kind: "plan_approval",
        blockingScope: "operation",
        status: "expired",
        resolvedAt: new Date(),
        promptPayload: { artifactId: "missing-artifact" },
        bindingSnapshot: { planArtifactId: "missing-artifact", inputRevision: op.inputRevision },
        expiresAt: new Date(Date.now() - 1_000),
    });
    await db.transaction(async (tx) => {
        await appendOperationEvent(tx, {
            projectId: op.projectId,
            projectPublicId: projectId,
            operationId: op.id,
            operationPublicId: operationId,
            eventType: "interaction.requested",
            visibility: "user",
            payload: { operationId, interactionId: staleId, kind: "plan_approval" },
        });
    });
    await db
        .update(projectOperations)
        .set({ status: "waiting_for_user" })
        .where(eq(projectOperations.id, op.id));
    await expect(
        revalidateInteraction(db, {
            workspaceId: workspaceId,
            userId: op.initiatedByUserId,
            projectPublicId: projectId,
            operationPublicId: operationId,
            interactionPublicId: staleId,
        }),
    ).rejects.toMatchObject({ code: "INTERACTION_EXPIRED" });

    await db
        .update(projectOperations)
        .set({ status: "failed", finishedAt: new Date() })
        .where(eq(projectOperations.id, op.id));
    await expect(
        revalidateInteraction(db, {
            workspaceId: workspaceId,
            userId: op.initiatedByUserId,
            projectPublicId: projectId,
            operationPublicId: operationId,
            interactionPublicId: staleId,
        }),
    ).rejects.toMatchObject({ code: "INTERACTION_EXPIRED" });
    const rows = await db
        .select()
        .from(operationInteractions)
        .where(eq(operationInteractions.operationId, op.id));
    expect(rows).toHaveLength(1);
});

it("Revalidate rejects plan artifacts from another operation and stale delivery candidates", async () => {
    const first = await createOp();
    const other = await createOp();
    const db = first.db;
    const [artifact] = await db
        .insert(artifacts)
        .values({
            publicId: nanoid(21),
            projectId: first.op.projectId,
            logicalKey: `other-${nanoid(6)}`,
            revision: 1,
            kind: "plan",
            sourceOperationId: other.op.id,
            inputRevision: first.op.inputRevision,
            contentJson: { summary: "other plan" },
            sha256: "f".repeat(64),
        })
        .returning();
    const planInteractionId = nanoid(21);
    await db.insert(operationInteractions).values({
        publicId: planInteractionId,
        projectId: first.op.projectId,
        operationId: first.op.id,
        kind: "plan_approval",
        blockingScope: "operation",
        status: "expired",
        resolvedAt: new Date(),
        promptPayload: { artifactId: artifact!.publicId },
        bindingSnapshot: {
            planArtifactId: artifact!.publicId,
            inputRevision: first.op.inputRevision,
        },
        expiresAt: new Date(Date.now() - 1_000),
    });
    await db
        .update(projectOperations)
        .set({ status: "waiting_for_user" })
        .where(eq(projectOperations.id, first.op.id));
    await db.transaction(async (tx) => {
        await appendOperationEvent(tx, {
            projectId: first.op.projectId,
            projectPublicId: first.projectId,
            operationId: first.op.id,
            operationPublicId: first.operationId,
            eventType: "interaction.requested",
            visibility: "user",
            payload: { operationId: first.operationId, interactionId: planInteractionId },
        });
    });
    await expect(
        revalidateInteraction(db, {
            workspaceId: first.workspaceId,
            userId: first.op.initiatedByUserId,
            projectPublicId: first.projectId,
            operationPublicId: first.operationId,
            interactionPublicId: planInteractionId,
        }),
    ).rejects.toMatchObject({ code: "INTERACTION_EXPIRED" });

    const [repo] = await db
        .select()
        .from(projectRepositories)
        .where(eq(projectRepositories.projectId, first.op.projectId));
    await db.insert(deliveryCandidates).values({
        publicId: nanoid(21),
        projectId: first.op.projectId,
        operationId: first.op.id,
        repositoryId: repo!.id,
        commitOid: "b".repeat(40),
        gitRef: "refs/heads/b",
        status: "ready",
    });
    const deliveryId = nanoid(21);
    await db.insert(operationInteractions).values({
        publicId: deliveryId,
        projectId: first.op.projectId,
        operationId: first.op.id,
        kind: "delivery_confirmation",
        blockingScope: "operation",
        status: "expired",
        resolvedAt: new Date(),
        promptPayload: { summary: "old candidate" },
        bindingSnapshot: { candidateId: "stale-candidate", commitOid: "a".repeat(40) },
        expiresAt: new Date(Date.now() - 1_000),
    });
    await db.transaction(async (tx) => {
        await appendOperationEvent(tx, {
            projectId: first.op.projectId,
            projectPublicId: first.projectId,
            operationId: first.op.id,
            operationPublicId: first.operationId,
            eventType: "interaction.requested",
            visibility: "user",
            payload: { operationId: first.operationId, interactionId: deliveryId },
        });
    });
    await expect(
        revalidateInteraction(db, {
            workspaceId: first.workspaceId,
            userId: first.op.initiatedByUserId,
            projectPublicId: first.projectId,
            operationPublicId: first.operationId,
            interactionPublicId: deliveryId,
        }),
    ).rejects.toMatchObject({ code: "INTERACTION_EXPIRED" });
});
