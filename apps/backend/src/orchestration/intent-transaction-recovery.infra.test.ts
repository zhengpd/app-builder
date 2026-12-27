import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    post,
    registerU0aLifecycle,
    state,
} from "../api/u0a-infra-fixtures.js";
import {
    agentRuns,
    deliveryCandidates,
    operationInteractions,
    projectOperations,
    projectRepositories,
} from "../infrastructure/db/schema/index.js";
import { loadOperationContext } from "./operation-loop.js";
import { checkAndPauseForDeliveryApproval } from "./delivery-approval-helper.js";
import { appendAssistantMessage } from "./orchestration-helpers.js";

registerU0aLifecycle();

async function submit(mode: "build" | "plan", prompt: string) {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const response = await post("/api/v1/projects/submit", { mode, prompt });
    expect(response.statusCode).toBe(201);
    return response.json().data as { projectId: string; operationId: string };
}

it("Stop and assistant message writes serialize without lock inversion", async () => {
    for (let index = 0; index < 4; index += 1) {
        const { projectId, operationId } = await submit("build", `并发停止测试 ${index}`);
        const db = fx.dbClient.db;
        const [op] = await db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.publicId, operationId));
        const [run] = await db.select().from(agentRuns).where(eq(agentRuns.operationId, op!.id));
        const conv = await db.query.conversations.findFirst({
            where: (table, { eq: equals }) => equals(table.id, run!.conversationId),
        });
        const appended = await post(
            `/api/v1/projects/${projectId}/operations/${operationId}/instructions`,
            {
                content: `待处理补充 ${index}`,
                clientSubmitId: nanoid(),
                deliveryMode: "steer",
            },
        );
        expect(appended.statusCode).toBe(201);
        await expect(
            Promise.all([
                post(`/api/v1/projects/${projectId}/operations/${operationId}/stop`, {}),
                appendAssistantMessage(db, {
                    projectId: op!.projectId,
                    projectPublicId: projectId,
                    conversationId: run!.conversationId,
                    conversationPublicId: conv!.publicId,
                    operationId: op!.id,
                    operationPublicId: operationId,
                    type: "chat",
                    content: "并发助手消息",
                }),
            ]),
        ).resolves.toBeDefined();
    }
}, 60_000);

it("stale plan approval answer is rejected without consuming the card", async () => {
    const { projectId, operationId } = await submit("plan", "旧计划审批失效");
    const db = fx.dbClient.db;
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    const interactionId = nanoid(21);
    await db.insert(operationInteractions).values({
        publicId: interactionId,
        projectId: op!.projectId,
        operationId: op!.id,
        kind: "plan_approval",
        blockingScope: "operation",
        status: "pending",
        promptPayload: { summary: "旧计划" },
        bindingSnapshot: { planArtifactId: "old-plan", inputRevision: op!.inputRevision - 1 },
        expiresAt: new Date(Date.now() + 60_000),
    });
    const response = await post(
        `/api/v1/projects/${projectId}/operations/${operationId}/interactions/${interactionId}/respond`,
        { decision: "approve", payload: {} },
    );
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe("INTERACTION_EXPIRED");
    const [after] = await db
        .select()
        .from(operationInteractions)
        .where(eq(operationInteractions.publicId, interactionId));
    expect(after?.status).toBe("pending");
}, 60_000);

it("old delivery approval for candidate A does not waive or approve candidate B", async () => {
    const { projectId, operationId } = await submit("build", "旧交付批准不能覆盖新候选");
    const db = fx.dbClient.db;
    const workerId = `worker-${nanoid(6)}`;
    const [op] = await db
        .update(projectOperations)
        .set({ status: "running", workerId, workerLeaseExpiresAt: new Date(Date.now() + 300_000) })
        .where(eq(projectOperations.publicId, operationId))
        .returning();
    const [repo] = await db
        .select()
        .from(projectRepositories)
        .where(eq(projectRepositories.projectId, op!.projectId));
    const [candidate] = await db
        .insert(deliveryCandidates)
        .values({
            publicId: nanoid(21),
            projectId: op!.projectId,
            operationId: op!.id,
            repositoryId: repo!.id,
            commitOid: "b".repeat(40),
            gitRef: "refs/heads/b",
            status: "ready",
            impactLevel: "low",
            hadPublicConfirmationGate: true,
        })
        .returning();
    await db.insert(operationInteractions).values({
        publicId: nanoid(21),
        projectId: op!.projectId,
        operationId: op!.id,
        kind: "delivery_confirmation",
        blockingScope: "operation",
        status: "answered",
        resolvedAt: new Date(),
        decisionPayload: { decision: "approve" },
        promptPayload: { summary: "old candidate A summary" },
        bindingSnapshot: { candidateId: "candidate-a", commitOid: "a".repeat(40) },
        expiresAt: new Date(Date.now() + 60_000),
    });
    const ctx = (await loadOperationContext(db, projectId, operationId))!;
    const paused = await checkAndPauseForDeliveryApproval(
        db,
        ctx,
        {
            id: candidate!.id,
            publicId: candidate!.publicId,
            commitOid: candidate!.commitOid,
            hadPublicConfirmationGate: candidate!.hadPublicConfirmationGate,
        },
        "new candidate B summary",
    );
    expect(paused).toBe(true);
    const pending = await db
        .select()
        .from(operationInteractions)
        .where(eq(operationInteractions.operationId, op!.id));
    const cards = pending.filter((row) => row.status === "pending");
    expect(cards).toHaveLength(1);
    expect((cards[0]!.bindingSnapshot as { candidateId?: string }).candidateId).toBe(
        candidate!.publicId,
    );
});
