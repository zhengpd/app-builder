import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { retryOperation } from "../domains/operations/operation-query-service.js";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    post,
    registerU0aLifecycle,
    state,
} from "../api/u0a-infra-fixtures.js";
import {
    agentExecutions,
    agentTasks,
    agentToolCalls,
    projectOperations,
} from "../infrastructure/db/schema/index.js";
import { recoverExpiredExecutions } from "./expired-execution-recovery.js";
import { loadOperationContext } from "./operation-loop.js";

registerU0aLifecycle();

it("closes unknown sandbox tools when an expired run becomes terminal so manual retry succeeds", async () => {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", {
        prompt: "Build a todo board",
        mode: "build",
    });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data;
    const db = fx.dbClient.db;
    const ctx = (await loadOperationContext(db, projectId, operationId))!;
    const lease = new Date(Date.now() + 60_000);
    await db
        .update(projectOperations)
        .set({ status: "running", finishedAt: null, workerLeaseExpiresAt: lease })
        .where(eq(projectOperations.id, ctx.operation.id));
    const [task] = await db
        .insert(agentTasks)
        .values({
            publicId: nanoid(),
            projectId: ctx.project.id,
            runId: ctx.run.operationId,
            role: "engineer",
            kind: "implement",
            title: "Write files",
            goal: "test",
            status: "running",
            inputRevision: 1,
        })
        .returning();
    const [execution] = await db
        .insert(agentExecutions)
        .values({
            publicId: nanoid(),
            projectId: ctx.project.id,
            runId: ctx.run.operationId,
            taskId: task!.id,
            attemptNumber: 1,
            status: "running",
            roleVersion: "v1",
            toolsetVersion: "v1",
            modelProfileSnapshot: {},
            leaseExpiresAt: lease,
        })
        .returning();
    await db.insert(agentToolCalls).values({
        publicId: nanoid(),
        operationId: ctx.operation.id,
        taskId: task!.id,
        executionId: execution!.id,
        sequence: 1,
        toolName: "sandbox_exec",
        status: "running",
        sideEffectLevel: "sandbox_write",
        sanitizedArgs: { command: "npm run typecheck" },
    });
    await db
        .update(agentExecutions)
        .set({ leaseExpiresAt: new Date(0) })
        .where(eq(agentExecutions.id, execution!.id));
    await db
        .update(projectOperations)
        .set({ workerLeaseExpiresAt: new Date(0) })
        .where(eq(projectOperations.id, ctx.operation.id));

    await recoverExpiredExecutions(db, new Date());

    const [afterOp] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.id, ctx.operation.id));
    expect(afterOp?.status).toBe("failed");
    expect(afterOp?.finishedAt).not.toBeNull();
    const [tool] = await db
        .select()
        .from(agentToolCalls)
        .where(eq(agentToolCalls.operationId, ctx.operation.id));
    expect(tool).toMatchObject({ status: "failed", errorCode: "EXECUTION_INTERRUPTED" });

    const retried = await retryOperation(db, {
        workspaceId: ctx.project.workspaceId,
        userId: ctx.operation.initiatedByUserId,
        projectPublicId: ctx.project.publicId,
        operationPublicId: ctx.operation.publicId,
    });
    expect(retried.operationId).not.toBe(ctx.operation.publicId);
});
