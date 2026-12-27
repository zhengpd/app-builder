import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { expect, it } from "vite-plus/test";
import { operationDetailResponseSchema } from "@app-builder/contracts";
import {
    assets,
    messages,
    operationInteractions,
    operationInstructions,
    projectOperations,
    projects,
} from "../infrastructure/db/schema/index.js";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    get,
    post,
    registerU0aLifecycle,
    state,
} from "./u0a-infra-fixtures.js";

registerU0aLifecycle();

async function createOperation() {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", { prompt: "Build an app" });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data as {
        projectId: string;
        operationId: string;
    };
    const db = fx.dbClient.db;
    const [row] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    const [project] = await db.select().from(projects).where(eq(projects.id, row!.projectId));
    return {
        db,
        row: row!,
        project: project!,
        url: `/api/v1/projects/${projectId}/operations/${operationId}`,
    };
}

it("loads conversation and elapsed HITL from the operation snapshot and revalidates at the scoped route", async () => {
    const { db, row, project, url } = await createOperation();
    const [previous] = await db
        .insert(operationInteractions)
        .values({
            publicId: nanoid(21),
            projectId: project.id,
            operationId: row.id,
            kind: "clarification",
            status: "expired",
            resolvedAt: new Date(),
            blockingScope: "operation",
            promptPayload: { q: "Approve this plan?" },
            bindingSnapshot: { rev: 1 },
            expiresAt: new Date(Date.now() - 1_000),
        })
        .returning();
    await db
        .update(projectOperations)
        .set({ status: "waiting_for_user" })
        .where(eq(projectOperations.id, row.id));
    const { appendOperationEvent } = await import("../domains/operations/operation-service.js");
    await db.transaction(async (tx) => {
        await appendOperationEvent(tx, {
            projectId: project.id,
            projectPublicId: project.publicId,
            operationId: row.id,
            operationPublicId: row.publicId,
            eventType: "interaction.requested",
            visibility: "user",
            payload: {
                operationId: row.publicId,
                interactionId: previous!.publicId,
                kind: "clarification",
            },
        });
    });
    const before = operationDetailResponseSchema.parse((await get(url)).json().data);
    expect(before.conversationId).toEqual(expect.any(String));
    expect(before.pendingInteractionIds).toEqual([]);
    expect(before.interactions).toEqual([
        expect.objectContaining({
            id: previous!.publicId,
            status: "expired",
            promptPayload: { q: "Approve this plan?" },
        }),
    ]);
    const unowned = url.replace(row.publicId, nanoid(21));
    const missing = await post(`${unowned}/interactions/${previous!.publicId}/revalidate`, {});
    expect(missing.statusCode).toBe(404);
    const created = await post(`${url}/interactions/${previous!.publicId}/revalidate`, {});
    expect(created.statusCode).toBe(201);
    const after = operationDetailResponseSchema.parse((await get(url)).json().data);
    expect(after.pendingInteractionIds).toEqual([created.json().data.id]);
});

async function seedInstructionAsset(project: typeof projects.$inferSelect) {
    const [asset] = await fx.dbClient.db
        .insert(assets)
        .values({
            publicId: nanoid(21),
            workspaceId: project.workspaceId,
            source: "user_upload",
            mimeType: "image/png",
            originalFilename: "reference.png",
            sizeBytes: 1n,
            sha256: "a".repeat(64),
            storageKey: nanoid(21),
        })
        .returning();
    return asset!;
}

it("resumes with the appended instruction and its asset atomically and replays a retry", async () => {
    const { db, row, project, url } = await createOperation();
    await db
        .update(projectOperations)
        .set({ status: "paused" })
        .where(eq(projectOperations.id, row.id));
    const asset = await seedInstructionAsset(project);
    const payload = {
        content: "Resume with the reference",
        clientSubmitId: nanoid(21),
        resumeIfPaused: true,
        assets: [{ assetId: nanoid(21), usageKind: "style_reference" }],
    };
    expect((await post(`${url}/instructions`, payload)).statusCode).toBe(404);
    expect((await get(url)).json().data.status).toBe("paused");
    expect(
        await db
            .select()
            .from(operationInstructions)
            .where(eq(operationInstructions.operationId, row.id)),
    ).toEqual([]);

    payload.assets[0]!.assetId = asset.publicId;
    const headers = { "idempotency-key": nanoid(21) };
    const first = await post(`${url}/instructions`, payload, headers);
    expect(first.statusCode).toBe(201);
    const retry = await post(`${url}/instructions`, payload, headers);
    expect(retry.json()).toEqual(first.json());
    expect((await get(url)).json().data.status).toBe("preparing");
    const instructions = await db
        .select()
        .from(operationInstructions)
        .where(eq(operationInstructions.operationId, row.id));
    expect(instructions).toHaveLength(1);
    const [message] = await db
        .select()
        .from(messages)
        .where(eq(messages.id, instructions[0]!.messageId));
    expect(message?.clientMessageId).toBe(payload.clientSubmitId);
    const [bound] = await db.select().from(assets).where(eq(assets.id, asset.id));
    expect(bound?.projectId).toBe(project.id);
});

it("returns eventCursor, allows read-only plan during paused build, and persists plan revision metadata", async () => {
    const { db, row, project, url } = await createOperation();
    const detail = operationDetailResponseSchema.parse((await get(url)).json().data);
    expect(detail.eventCursor).toBe(`${row.publicId}:1`);

    await db
        .update(projectOperations)
        .set({ status: "paused" })
        .where(eq(projectOperations.id, row.id));

    const convId = detail.conversationId!;
    const msgUrl = `/api/v1/projects/${project.publicId}/conversations/${convId}/messages`;

    const buildBlocked = await post(msgUrl, {
        content: "Start a second build while paused",
        mode: "build",
        clientMessageId: nanoid(21),
    });
    expect(buildBlocked.statusCode).toBe(409);

    const planAllowed = await post(msgUrl, {
        content: "Revise plan to add CSV export",
        mode: "plan",
        clientMessageId: nanoid(21),
        approvedPlanArtifactId: "art_plan_v1",
    });
    expect(planAllowed.statusCode).toBe(202);
    expect(planAllowed.json().data.message.metadata.approvedPlanArtifactId).toBe("art_plan_v1");
});
