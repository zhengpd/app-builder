import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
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
    conversationSummaries,
    messages,
    operationInstructions,
    projectOperations,
} from "../infrastructure/db/schema/index.js";
import {
    beforeUnresolvedInput,
    isEffectiveMessage,
    isEffectiveSummary,
} from "./effective-input.js";

registerU0aLifecycle();

async function createFollowup() {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submission = await post("/api/v1/projects/submit", { prompt: "Build a board" });
    const { projectId, operationId } = submission.json().data;
    const response = await post(
        `/api/v1/projects/${projectId}/operations/${operationId}/instructions`,
        { content: "Add search", clientSubmitId: nanoid() },
        { "idempotency-key": nanoid() },
    );
    expect(response.statusCode).toBe(201);
    const [row] = await fx.dbClient.db
        .select({ instruction: operationInstructions, sequence: messages.sequence })
        .from(operationInstructions)
        .innerJoin(projectOperations, eq(projectOperations.id, operationInstructions.operationId))
        .innerJoin(messages, eq(messages.id, operationInstructions.messageId))
        .where(eq(projectOperations.publicId, operationId));
    return row!;
}

it("excludes unapproved instructions and invalidates summaries by status and update time", async () => {
    const db = fx.dbClient.db;
    const { instruction, sequence } = await createFollowup();
    const summaryTime = new Date("2026-01-01T00:00:00.000Z");
    const beforeSummary = new Date("2025-12-31T23:00:00.000Z");
    const afterSummary = new Date("2026-01-01T01:00:00.000Z");
    const [old] = await db
        .insert(conversationSummaries)
        .values({
            projectId: instruction.projectId,
            conversationId: instruction.conversationId,
            coveredThroughMessageSeq: sequence,
            summaryText: "Add search",
            createdAt: summaryTime,
        })
        .returning();
    const visible = () =>
        db
            .select({ content: messages.content })
            .from(messages)
            .where(and(eq(messages.operationId, instruction.operationId), isEffectiveMessage()));
    const oldSummaryVisible = async () =>
        db
            .select()
            .from(conversationSummaries)
            .where(and(eq(conversationSummaries.id, old!.id), isEffectiveSummary()));
    const setState = async (status: string, updatedAt: Date) => {
        await db
            .update(operationInstructions)
            .set({ status, updatedAt })
            .where(eq(operationInstructions.id, instruction.id));
    };

    for (const status of ["pending", "evaluating", "awaiting_confirmation"]) {
        await setState(status, beforeSummary);
        expect((await visible()).some((row) => row.content === "Add search")).toBe(false);
        expect(await oldSummaryVisible()).toHaveLength(0);
    }
    for (const status of ["rejected", "cancelled", "deferred_after_commit"]) {
        await setState(status, beforeSummary);
        expect((await visible()).some((row) => row.content === "Add search")).toBe(false);
        expect(await oldSummaryVisible()).toHaveLength(1);
    }
    await setState("merged", beforeSummary);
    expect((await visible()).some((row) => row.content === "Add search")).toBe(true);
    expect(await oldSummaryVisible()).toHaveLength(1);
    expect(
        await db
            .select()
            .from(messages)
            .where(and(eq(messages.id, instruction.messageId), beforeUnresolvedInput())),
    ).toHaveLength(1);

    await setState("merged", afterSummary);
    expect(await oldSummaryVisible()).toHaveLength(0);
    const [fresh] = await db
        .insert(conversationSummaries)
        .values({
            projectId: instruction.projectId,
            conversationId: instruction.conversationId,
            coveredThroughMessageSeq: sequence,
            summaryText: "Add search merged",
            createdAt: new Date("2026-01-01T02:00:00.000Z"),
        })
        .returning();
    expect(
        await db
            .select()
            .from(conversationSummaries)
            .where(and(eq(conversationSummaries.id, fresh!.id), isEffectiveSummary())),
    ).toHaveLength(1);
});
