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
} from "../../api/u0a-infra-fixtures.js";
import { agentToolCalls, projectOperations } from "../../infrastructure/db/schema/index.js";
import { InMemorySandboxProvider } from "../../infrastructure/sandbox/sandbox-provider.js";
import { createLocalObjectStore } from "../../infrastructure/storage/local-object-store.js";
import { loadOperationContext } from "../../orchestration/operation-loop.js";
import { runTrackedRoleTask } from "../../orchestration/role-orchestrator.js";
import { executeToolCall, type ToolExecutionContext } from "../../orchestration/tool-executor.js";
import { purgeExpiredOperationDetails } from "./retention-service.js";

registerU0aLifecycle();

it("deletes externalized raw tool output objects together with 30-day DB detail rows", async () => {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    const cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    state.cookie = cookie;
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", {
        mode: "build",
        prompt: "Retention external object cleanup",
    });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data as {
        projectId: string;
        operationId: string;
    };
    const db = fx.dbClient.db;
    const baseCtx = await loadOperationContext(db, projectId, operationId);
    const workerId = `ret-${nanoid(5)}`;
    await db
        .update(projectOperations)
        .set({
            status: "running",
            workerId,
            workerLeaseExpiresAt: new Date(Date.now() + 120_000),
        })
        .where(eq(projectOperations.id, baseCtx!.operation.id));
    const ctx = {
        ...(await loadOperationContext(db, projectId, operationId))!,
        workerId,
    };

    const provider = new InMemorySandboxProvider();
    const sandbox = await provider.provision({
        name: "ret-sbx",
        kind: "build",
        image: "node:22",
    });
    const bigBody = `api_key=sk-raw-secret-token\n${"password: string;\n".repeat(2_000)}`;
    const store = createLocalObjectStore(fx.env.AB_DATA_ROOT);

    await runTrackedRoleTask(
        db,
        ctx,
        { role: "engineer", kind: "implement", title: "seed tool", goal: "seed" },
        async (handles) => {
            if (provider.writeFiles) {
                await provider.writeFiles(sandbox.id, [
                    { path: "/workspace/src/big.ts", content: bigBody },
                ]);
            }
            const toolCtx: ToolExecutionContext = {
                sandboxProvider: provider,
                sandboxId: sandbox.id,
                workspaceRoot: "/workspace",
                lockedPaths: new Set(),
                mode: "build",
                role: "engineer",
                db,
                operationId: ctx.operation.id,
                projectId: ctx.project.id,
                taskId: handles.taskId,
                executionId: handles.executionId,
                objectStore: store,
            };
            const result = await executeToolCall(toolCtx, {
                id: "call-big-read",
                name: "repo_read_file",
                parsedArguments: { path: "src/big.ts" },
            });
            expect(result.output).not.toContain("[redacted]");
            return result;
        },
    );

    const [row] = await db
        .select()
        .from(agentToolCalls)
        .where(eq(agentToolCalls.operationId, ctx.operation.id));
    expect(row?.resultObjectKey).toBeTruthy();
    expect(await store.get(row!.resultObjectKey!)).not.toBeNull();
    expect(JSON.stringify(row?.resultSummary ?? {})).not.toContain("sk-raw-secret-token");

    const now = new Date();
    await db
        .update(projectOperations)
        .set({
            status: "failed",
            phase: null,
            finishedAt: new Date(now.getTime() - 31 * 86_400_000),
            workerId: null,
            workerLeaseExpiresAt: null,
        })
        .where(eq(projectOperations.id, ctx.operation.id));

    const purged = await purgeExpiredOperationDetails(db, now, fx.env.AB_DATA_ROOT);
    expect(purged).toBeGreaterThanOrEqual(1);
    const remaining = await db
        .select()
        .from(agentToolCalls)
        .where(eq(agentToolCalls.operationId, ctx.operation.id));
    expect(remaining).toHaveLength(0);
    await expect(store.get(row!.resultObjectKey!)).rejects.toBeDefined();
    await provider.terminate(sandbox.id);
}, 60_000);
