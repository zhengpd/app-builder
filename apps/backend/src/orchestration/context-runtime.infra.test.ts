import { nanoid } from "nanoid";
import { and, desc, eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import {
    MockModelProviderAdapter,
    ModelGateway,
    ProviderRequestError,
    type ModelProviderAdapter,
} from "../agents/model-gateway.js";
import { CircuitBreakerTracker } from "../agents/runtime-engine.js";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    post,
    registerU0aLifecycle,
    state,
} from "../api/u0a-infra-fixtures.js";
import {
    agentContextCheckpoints,
    agentContextEpochs,
    agentExecutions,
    agentTasks,
    agentMessages,
    agentToolCalls,
    modelRequests,
    operationInstructions,
    operationInteractions,
    operationUsageSummaries,
    outboxEvents,
    projectOperations,
    usageReservations,
} from "../infrastructure/db/schema/index.js";
import { createOutboxDispatcher } from "../infrastructure/queue/outbox-dispatcher.js";
import { InMemorySandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { prepareSandboxWorkspace } from "./build-verifier.js";
import {
    assertExecutionFence,
    claimOperationWorker,
    ExecutionLeaseLost,
    releaseOperationWorker,
} from "./execution-fence.js";
import { currentRunBudget, newRunBudget } from "./run-budget.js";
import {
    compactContextEpoch,
    loadRecoveredContextMessages,
    loadUnjournaledMergedSteerTexts,
    openContextEpoch,
} from "./context-epoch.js";
import { trackModelAttempt } from "./model-attempt-ledger.js";
import { runTrackedRoleTask } from "./role-orchestrator.js";
import {
    recoverExpiredExecutions,
    recoverOrphanedRunningOperations,
} from "./expired-execution-recovery.js";
import {
    checkOperationControlState,
    loadOperationContext,
    runModelToolLoop,
} from "./operation-loop.js";
import {
    loadWorkspaceCheckpoint,
    releaseFinishedWorkspaceCheckpoints,
    saveWorkspaceCheckpoint,
} from "./workspace-checkpoint.js";
import { executeAgentOperation } from "./operation-runner.js";
import { buildDefaultModelProfile, recordOperationFailure } from "./orchestration-helpers.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";
import { handleToolResultRead } from "./tool-executor.js";

registerU0aLifecycle();

it("publishes a compressed epoch and continues beyond legacy Plan limits", async () => {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", { prompt: "Create a list", mode: "plan" });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data;
    const base = buildDefaultModelProfile(fx.env);
    let planningTurns = 0;
    const endpoint = {
        ...base.endpoints[base.routing.planning]!,
        contextWindowTokens: 24_000,
        maxOutputTokens: 2_048,
    };
    const gateway = new ModelGateway(
        { ...base, endpoints: { ...base.endpoints, [endpoint.id]: endpoint } },
        new MockModelProviderAdapter((_endpoint, request, attempt) => {
            const usage = {
                type: "usage",
                usage: { prompt_tokens: 500, completion_tokens: 200 },
            } as const;
            if (request.purpose === "summarization") {
                return [
                    {
                        type: "text_delta",
                        text: '{"notes":["Re-read the current list implementation."]}',
                    },
                    usage,
                    { type: "done", finishReason: "stop" },
                ];
            }
            if (request.purpose !== "planning" || ++planningTurns >= 17) {
                return [
                    { type: "text_delta", text: "Implement a list." },
                    usage,
                    { type: "done", finishReason: "stop" },
                ];
            }
            return [
                { type: "text_delta", text: "Consider the list behavior. ".repeat(410) },
                {
                    type: "tool_call_delta",
                    index: 0,
                    id: `call-${attempt}`,
                    name: "repo_list_files",
                    argumentsDelta: JSON.stringify({ subpath: `src/probe-${attempt}` }),
                },
                usage,
                { type: "done", finishReason: "tool_calls" },
            ];
        }),
        { maxRetries: 0 },
    );
    const db = fx.dbClient.db;
    await executeAgentOperation(
        {
            db,
            env: fx.env,
            logger: fx.app.log,
            sandboxProvider: new InMemorySandboxProvider(),
            modelGateway: gateway,
        },
        { projectPublicId: projectId, operationPublicId: operationId },
    );
    const [operation] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    const op = operation!.id;
    expect(planningTurns).toBe(17);
    expect(operation?.errorCode).toBeNull();
    const checkpoints = await db
        .select()
        .from(agentContextCheckpoints)
        .where(eq(agentContextCheckpoints.operationId, op));
    expect(
        checkpoints.some((checkpoint) => checkpoint.toEpochId !== null),
        `Operation status: ${operation?.status} / ${operation?.errorCode}`,
    ).toBe(true);
    const payload = checkpoints.find((checkpoint) => checkpoint.toEpochId !== null)!
        .summaryPayload as Record<string, unknown>;
    expect(payload.original_goal).toBe("Create a list");
    expect(payload.input_revision).toBe(1);
    expect(payload.modified_files).toEqual([]);
    expect(payload.completed_side_effects).toEqual([]);
    expect(payload.unresolved_issues).toEqual([]);
    expect(Array.isArray(payload.referenced_artifact_ids)).toBe(true);
    const recoveredContext = await loadOperationContext(db, projectId, operationId);
    expect(recoveredContext).not.toBeNull();
    const recoveredMessages = await loadRecoveredContextMessages(db, recoveredContext!);
    expect(
        recoveredMessages.some((message) =>
            message.content.some(
                (part) => part.type === "text" && part.text.includes("Working notes"),
            ),
        ),
    ).toBe(true);
    const journal = await db.select().from(agentMessages).where(eq(agentMessages.operationId, op));
    expect(journal.some((message) => message.role === "tool" && message.toolBatchId)).toBe(true);
    const requests = await db.select().from(modelRequests).where(eq(modelRequests.operationId, op));
    expect(
        requests.some((request) => request.purpose === "summarization" && request.epochId !== null),
    ).toBe(true);
    const reservations = await db
        .select()
        .from(usageReservations)
        .where(eq(usageReservations.operationId, op));
    expect(reservations).toHaveLength(requests.length);
    expect(reservations.every((reservation) => reservation.status === "settled")).toBe(true);
    const objectStore = createLocalObjectStore(fx.env.AB_DATA_ROOT);
    const objectKey = await objectStore.put(Buffer.from("0123456789abcdef"), "tool-results/test");
    const [toolCall] = await db
        .select()
        .from(agentToolCalls)
        .where(eq(agentToolCalls.operationId, op))
        .limit(1);
    expect(toolCall).toBeDefined();
    await db
        .update(agentToolCalls)
        .set({ resultObjectKey: objectKey })
        .where(eq(agentToolCalls.id, toolCall!.id));
    const readCtx = {
        db,
        objectStore,
        sandboxProvider: new InMemorySandboxProvider(),
        sandboxId: "test",
        workspaceRoot: "/workspace",
        lockedPaths: new Set<string>(),
        mode: "plan" as const,
        role: "product_manager" as const,
        projectId: recoveredContext!.project.id,
        operationId: op,
    };
    const firstChunk = await handleToolResultRead(readCtx, {
        resultObjectKey: objectKey,
        limit: 5,
    });
    expect(firstChunk.ok).toBe(true);
    expect(JSON.parse(firstChunk.output)).toMatchObject({
        content: "01234",
        offset: 0,
        nextOffset: 5,
        totalCharacters: 16,
    });
    const wrongOperation = await handleToolResultRead(
        { ...readCtx, operationId: op + 1n },
        { resultObjectKey: objectKey },
    );
    expect(wrongOperation.ok).toBe(false);
    const [latestExecution] = await db
        .select()
        .from(agentExecutions)
        .where(eq(agentExecutions.runId, op))
        .orderBy(desc(agentExecutions.id))
        .limit(1);
    expect(latestExecution).toBeDefined();
    await db
        .update(agentExecutions)
        .set({ workerId: "new-worker" })
        .where(eq(agentExecutions.id, latestExecution!.id));
    await db
        .update(projectOperations)
        .set({
            status: "running",
            finishedAt: null,
            workerId: "new-worker",
            workerLeaseExpiresAt: new Date(Date.now() + 60_000),
        })
        .where(eq(projectOperations.id, op));
    const failureInput = {
        projectId: recoveredContext!.project.id,
        projectPublicId: recoveredContext!.project.publicId,
        conversationId: recoveredContext!.conversation.id,
        conversationPublicId: recoveredContext!.conversation.publicId,
        operationId: op,
        operationPublicId: recoveredContext!.operation.publicId,
        kind: recoveredContext!.operation.kind,
        errorCode: "INTERNAL_ERROR",
        userMessage: "Worker ownership must gate failure transitions.",
    };
    await recordOperationFailure(db, { ...failureInput, expectedWorkerId: "old-worker" });
    expect(
        (
            await db
                .select({ status: projectOperations.status })
                .from(projectOperations)
                .where(eq(projectOperations.id, op))
        )[0]?.status,
    ).toBe("running");
    await recordOperationFailure(db, { ...failureInput, expectedWorkerId: "new-worker" });
    expect(
        (
            await db
                .select({ status: projectOperations.status })
                .from(projectOperations)
                .where(eq(projectOperations.id, op))
        )[0]?.status,
    ).toBe("failed");
    const [summaryRow] = await db
        .select()
        .from(operationUsageSummaries)
        .where(eq(operationUsageSummaries.operationId, op));
    expect(summaryRow?.requestCount).toBe(requests.length);
    expect(Number(summaryRow?.totalCost ?? "0")).toBeGreaterThan(0);
    await db
        .update(projectOperations)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(projectOperations.id, op));
    await db.delete(operationUsageSummaries).where(eq(operationUsageSummaries.operationId, op));
}, 30_000);

it("recovers a saved workspace after an expired Worker and fences out the old execution", async () => {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", { prompt: "Build a list", mode: "build" });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data;
    const db = fx.dbClient.db;
    const ctx = await loadOperationContext(db, projectId, operationId);
    expect(ctx).not.toBeNull();
    await db
        .update(projectOperations)
        .set({ status: "running", phase: "implementing" })
        .where(eq(projectOperations.id, ctx!.operation.id));
    const [task] = await db
        .insert(agentTasks)
        .values({
            publicId: nanoid(),
            projectId: ctx!.project.id,
            runId: ctx!.run.operationId,
            role: "engineer",
            kind: "implement",
            title: "Write files",
            goal: "Write files",
            status: "running",
            inputRevision: 1,
        })
        .returning();
    const [execution] = await db
        .insert(agentExecutions)
        .values({
            publicId: nanoid(),
            projectId: ctx!.project.id,
            runId: ctx!.run.operationId,
            taskId: task!.id,
            attemptNumber: 1,
            status: "running",
            roleVersion: "v1",
            toolsetVersion: "v1",
            modelProfileSnapshot: {},
            leaseExpiresAt: new Date(Date.now() + 60_000),
        })
        .returning();
    await db
        .update(agentTasks)
        .set({ currentExecutionId: execution!.id })
        .where(eq(agentTasks.id, task!.id));
    const provider = new InMemorySandboxProvider();
    const sandbox = await provider.provision({
        name: "workspace-test",
        kind: "build",
        image: "test",
    });
    await prepareSandboxWorkspace(
        provider,
        sandbox.id,
        [{ path: "src/list.ts", content: "export const list = [];" }],
        "/workspace",
    );
    const deps = { db, env: fx.env };
    const sandboxRef = { provider, id: sandbox.id, root: "/workspace" };
    try {
        await saveWorkspaceCheckpoint(deps, ctx!, sandboxRef, execution!.id);
        await db
            .update(agentExecutions)
            .set({ leaseExpiresAt: new Date(0) })
            .where(eq(agentExecutions.id, execution!.id));
        await recoverExpiredExecutions(db);
        const [recovered] = await db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, ctx!.operation.id));
        expect(recovered?.status).toBe("preparing");
        expect((await loadWorkspaceCheckpoint(deps, ctx!))?.files).toEqual([
            { path: "src/list.ts", content: "export const list = [];" },
        ]);
        await expect(
            assertExecutionFence(db, ctx!.operation.id, execution!.id),
        ).rejects.toBeInstanceOf(ExecutionLeaseLost);
    } finally {
        await db
            .update(projectOperations)
            .set({ status: "cancelled", finishedAt: new Date() })
            .where(eq(projectOperations.id, ctx!.operation.id));
        await releaseFinishedWorkspaceCheckpoints(deps, ctx!);
        await provider.terminate(sandbox.id);
    }
});

it("returns a stale running plan operation with no live execution to the queue", async () => {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", {
        prompt: "Plan a list",
        mode: "plan",
    });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data;
    const db = fx.dbClient.db;
    const ctx = await loadOperationContext(db, projectId, operationId);
    expect(ctx).not.toBeNull();
    const runId = ctx!.run.operationId;
    await db
        .update(projectOperations)
        .set({ status: "running", phase: "planning", updatedAt: new Date(0) })
        .where(eq(projectOperations.id, ctx!.operation.id));
    try {
        expect(await recoverOrphanedRunningOperations(db)).toBeGreaterThan(0);
        const [recovered] = await db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, ctx!.operation.id));
        expect(recovered?.status).toBe("preparing");
        expect(recovered?.finishedAt).toBeNull();
        const [live] = await db
            .select({ id: agentExecutions.id })
            .from(agentExecutions)
            .where(eq(agentExecutions.runId, runId))
            .limit(1);
        expect(live).toBeUndefined();
    } finally {
        await db
            .update(projectOperations)
            .set({ status: "cancelled", finishedAt: new Date() })
            .where(eq(projectOperations.id, ctx!.operation.id));
    }
});

it("fails a stale running build without a workspace snapshot instead of replaying it", async () => {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", {
        prompt: "Build a list",
        mode: "build",
    });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data;
    const db = fx.dbClient.db;
    const ctx = await loadOperationContext(db, projectId, operationId);
    expect(ctx).not.toBeNull();
    await db
        .update(projectOperations)
        .set({ status: "running", phase: "verifying", updatedAt: new Date(0) })
        .where(eq(projectOperations.id, ctx!.operation.id));
    try {
        expect(await recoverOrphanedRunningOperations(db)).toBeGreaterThan(0);
        const [recovered] = await db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, ctx!.operation.id));
        expect(recovered?.status).toBe("failed");
        expect(recovered?.errorCode).toBe("INTERNAL_ERROR");
        expect(recovered?.finishedAt).not.toBeNull();
    } finally {
        await db
            .update(projectOperations)
            .set({ status: "cancelled", finishedAt: new Date() })
            .where(eq(projectOperations.id, ctx!.operation.id));
    }
});

async function setupClaimedOperation(mode: "plan" | "build", workerId: string, prompt: string) {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", { prompt, mode });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data;
    const db = fx.dbClient.db;
    const baseCtx = await loadOperationContext(db, projectId, operationId);
    expect(baseCtx).not.toBeNull();
    const leaseExpiresAt = new Date(Date.now() + 60_000);
    await db
        .update(projectOperations)
        .set({
            status: "running",
            finishedAt: null,
            workerId,
            workerLeaseExpiresAt: leaseExpiresAt,
        })
        .where(eq(projectOperations.id, baseCtx!.operation.id));
    const ctx = (await loadOperationContext(db, projectId, operationId))!;
    const op = ctx.operation.id;
    const insertRunningTask = async (role: string, kind: string) => {
        const [task] = await db
            .insert(agentTasks)
            .values({
                publicId: nanoid(),
                projectId: ctx.project.id,
                runId: ctx.run.operationId,
                role,
                kind,
                title: `${kind} task`,
                goal: "test",
                status: "running",
                inputRevision: ctx.operation.inputRevision,
                attemptCount: 1,
                startedAt: new Date(),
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
                workerId,
                roleVersion: "v1",
                toolsetVersion: "v1",
                modelProfileSnapshot: {},
                leaseExpiresAt: new Date(Date.now() + 60_000),
                startedAt: new Date(),
            })
            .returning();
        await db
            .update(agentTasks)
            .set({ currentExecutionId: execution!.id })
            .where(eq(agentTasks.id, task!.id));
        return { task: task!, execution: execution! };
    };
    const cleanup = async () => {
        await db.delete(operationUsageSummaries).where(eq(operationUsageSummaries.operationId, op));
        await db
            .update(projectOperations)
            .set({
                status: "cancelled",
                finishedAt: new Date(),
                workerId: null,
                workerLeaseExpiresAt: null,
            })
            .where(eq(projectOperations.id, op));
    };
    return {
        db,
        ctx: { ...ctx, workerId },
        op,
        insertRunningTask,
        cleanup,
    };
}

it("merges an in-scope instruction exactly once and advances the Run input revision", async () => {
    const env = await setupClaimedOperation("plan", "w-steer", "Plan a todo list");
    const { db, ctx, op } = env;
    try {
        const appended = await post(
            `/api/v1/projects/${ctx.project.publicId}/operations/${ctx.operation.publicId}/instructions`,
            { content: "Plan a todo list", clientSubmitId: nanoid(), deliveryMode: "steer" },
        );
        expect(appended.statusCode).toBe(201);
        const [instruction] = await db
            .select()
            .from(operationInstructions)
            .where(eq(operationInstructions.publicId, appended.json().data.id));
        const initialRevision = ctx.operation.inputRevision;
        const first = await checkOperationControlState(db, ctx);
        expect(first.stopped).toBe(false);
        expect(first.steerMessages).toContain("Plan a todo list");
        const second = await checkOperationControlState(db, ctx);
        expect(second.steerMessages).toEqual([]);
        const [updatedInstruction] = await db
            .select()
            .from(operationInstructions)
            .where(eq(operationInstructions.id, instruction!.id));
        expect(updatedInstruction?.status).toBe("merged");
        expect(updatedInstruction).toMatchObject({
            scopeDecision: "in_scope",
            appliedInputRevision: initialRevision + 1,
        });
        const [operation] = await db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, op));
        expect(operation?.inputRevision).toBe(initialRevision + 1);
        expect(ctx.operation.inputRevision).toBe(operation?.inputRevision);
    } finally {
        await env.cleanup();
    }
});

async function expectResumeDispatchedAfterRelease(
    db: (typeof fx.dbClient)["db"],
    operationId: bigint,
    workerId: string,
) {
    const dispatcher = createOutboxDispatcher(db, fx.env.REDIS_URL, "steer-test");
    const readResumeStatus = async () => {
        const [event] = await db
            .select({ status: outboxEvents.status })
            .from(outboxEvents)
            .where(
                and(
                    eq(outboxEvents.aggregateId, operationId),
                    eq(outboxEvents.eventType, "operation.resumed"),
                ),
            );
        return event?.status;
    };
    try {
        await dispatcher.dispatchBatch(100);
        expect(await readResumeStatus()).toBe("pending");
        await releaseOperationWorker(db, operationId, workerId);
        await dispatcher.dispatchBatch(100);
        expect(await readResumeStatus()).toBe("published");
    } finally {
        await dispatcher.close();
    }
}

it.each(["approve", "reject"] as const)(
    "waits for explicit scope confirmation and handles %s without applying the instruction twice",
    async (decision) => {
        const env = await setupClaimedOperation("plan", "w-steer-scope", "Plan a todo list");
        const { db, ctx, op } = env;
        const url = `/api/v1/projects/${ctx.project.publicId}/operations/${ctx.operation.publicId}`;
        const revision = ctx.operation.inputRevision;
        try {
            const payload = {
                content: "Also design an account delegation system",
                clientSubmitId: nanoid(),
                deliveryMode: "steer",
            };
            const appended = await post(`${url}/instructions`, payload);
            expect(appended.statusCode).toBe(201);
            const retry = await post(`${url}/instructions`, payload);
            expect(retry.json().data.id).toBe(appended.json().data.id);
            let saves = 0;
            const pending = await checkOperationControlState(db, ctx, undefined, {
                beforeScopeWait: async () => {
                    saves += 1;
                },
            });
            expect(pending).toEqual({ stopped: true, steerMessages: [], scopeWaiting: true });
            expect(saves).toBe(1);
            const [interaction] = await db
                .select()
                .from(operationInteractions)
                .where(eq(operationInteractions.operationId, op));
            expect(interaction).toMatchObject({
                kind: "scope_change_confirmation",
                status: "pending",
            });
            const response = `${url}/interactions/${interaction!.publicId}/respond`;
            const answer = await post(response, { decision: "answer", payload: {} });
            expect(answer.statusCode).toBe(400);
            const resolutions = await Promise.all([
                post(response, { decision, payload: {} }),
                post(response, { decision, payload: {} }),
            ]);
            expect(resolutions.map((result) => result.statusCode).sort()).toEqual([200, 409]);
            const [updated] = await db
                .select()
                .from(projectOperations)
                .where(eq(projectOperations.id, op));
            const [instruction] = await db
                .select()
                .from(operationInstructions)
                .where(eq(operationInstructions.operationId, op));
            const approved = decision === "approve";
            expect(updated).toMatchObject({
                status: "preparing",
                inputRevision: revision + Number(approved),
            });
            expect(instruction).toMatchObject({
                status: approved ? "merged" : "rejected",
                scopeDecision: "out_of_scope",
                appliedInputRevision: approved ? revision + 1 : null,
            });
            await expectResumeDispatchedAfterRelease(db, op, ctx.workerId!);
        } finally {
            await env.cleanup();
        }
    },
);

it("aborts an active model stream at the Run deadline and records a recoverable reservation", async () => {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", { prompt: "Plan a list", mode: "plan" });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data;
    let calls = 0;
    const adapter: ModelProviderAdapter = {
        async *streamChat(_endpoint, _request, signal) {
            calls += 1;
            yield { type: "text_delta", text: "Working" };
            await new Promise<void>((_resolve, reject) => {
                if (!signal) return reject(new Error("Model stream did not receive a Run signal"));
                if (signal.aborted) return reject(signal.reason);
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
        },
    };
    const db = fx.dbClient.db;
    await executeAgentOperation(
        {
            db,
            env: { ...fx.env, AB_DEFAULT_RUN_MAX_DURATION_SECONDS: 1 },
            logger: fx.app.log,
            sandboxProvider: new InMemorySandboxProvider(),
            modelGateway: new ModelGateway(buildDefaultModelProfile(fx.env), adapter),
        },
        { projectPublicId: projectId, operationPublicId: operationId },
    );
    const [operation] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    expect(calls).toBe(1);
    expect(operation).toMatchObject({
        status: "failed",
        errorCode: "BUDGET_EXCEEDED",
        workerId: null,
    });
    expect(currentRunBudget(operation?.budgetSnapshot)).toMatchObject({ duration_limit_ms: 1000 });
    try {
        const modelCalls = await db
            .select()
            .from(modelRequests)
            .where(eq(modelRequests.operationId, operation!.id));
        const reserves = await db
            .select()
            .from(usageReservations)
            .where(eq(usageReservations.operationId, operation!.id));
        expect(modelCalls).toEqual([
            expect.objectContaining({ status: "timeout", usageSource: "unknown" }),
        ]);
        expect(reserves).toEqual([expect.objectContaining({ status: "pending_reconciliation" })]);
    } finally {
        await db
            .delete(operationUsageSummaries)
            .where(eq(operationUsageSummaries.operationId, operation!.id));
    }
});

it("accumulates active time across fenced claims without charging queued or expired lease gaps", async () => {
    const env = await setupClaimedOperation("plan", "clock-old", "Plan a list");
    const { db, op } = env;
    try {
        const now = Date.now();
        const budget = newRunBudget(fx.env, "plan");
        await db
            .update(projectOperations)
            .set({
                status: "preparing",
                workerId: "clock-old",
                workerLeaseExpiresAt: new Date(now - 10_000),
                budgetSnapshot: { ...budget, elapsed_ms: 500, active_since_ms: now - 12_000 },
            })
            .where(eq(projectOperations.id, op));

        expect(await claimOperationWorker(db, op, "clock-new", budget)).toBe(true);
        await releaseOperationWorker(db, op, "clock-old");
        const [claimed] = await db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, op));
        expect(claimed?.workerId).toBe("clock-new");
        expect(currentRunBudget(claimed?.budgetSnapshot)).toMatchObject({ elapsed_ms: 2500 });

        await releaseOperationWorker(db, op, "clock-new");
        const [released] = await db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, op));
        const closed = currentRunBudget(released?.budgetSnapshot);
        expect(closed?.active_since_ms).toBeUndefined();
        expect(closed?.elapsed_ms).toBeGreaterThanOrEqual(2500);

        expect(
            await claimOperationWorker(db, op, "clock-resume", { ...budget, max_cost: 99 }),
        ).toBe(true);
        const [resumed] = await db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, op));
        expect(currentRunBudget(resumed?.budgetSnapshot)).toMatchObject({
            elapsed_ms: closed?.elapsed_ms,
            max_cost: budget.max_cost,
        });
    } finally {
        await env.cleanup();
    }
});

it("uses exact reservation comparisons and independent time and cost gates", async () => {
    const env = await setupClaimedOperation("plan", "budget-v2", "Plan a list");
    const { db, ctx, op } = env;
    try {
        const profile = buildDefaultModelProfile(fx.env);
        const endpoint = {
            ...profile.endpoints[profile.routing.planning]!,
            pricingPerMillion: {
                currency: "USD",
                inputPerMillionUsd: 1_000_000,
                outputPerMillionUsd: 0,
                cacheReadPerMillionUsd: 0,
            },
        };
        const budget = { ...newRunBudget(fx.env, "plan"), max_cost: 1 };
        await db
            .update(projectOperations)
            .set({ budgetSnapshot: budget })
            .where(eq(projectOperations.id, op));
        const attempt = trackModelAttempt({
            db,
            ctx,
            purpose: "planning",
            requestCeilings: { plan: 1, build: 1 },
        });
        await attempt(endpoint, { estimatedTokens: 1, outputReserve: 0 });
        await expect(
            attempt(endpoint, { estimatedTokens: 1, outputReserve: 0 }),
        ).rejects.toMatchObject({ details: { reason: "RUN_COST_LIMIT", requests: 1 } });
        await db
            .update(projectOperations)
            .set({
                budgetSnapshot: { ...budget, elapsed_ms: budget.duration_limit_ms },
            })
            .where(eq(projectOperations.id, op));
        await expect(
            attempt(endpoint, { estimatedTokens: 0, outputReserve: 0 }),
        ).rejects.toMatchObject({ details: { reason: "RUN_DURATION_LIMIT" } });
        const requests = await db
            .select()
            .from(modelRequests)
            .where(eq(modelRequests.operationId, op));
        expect(requests).toHaveLength(1);
    } finally {
        await env.cleanup();
    }
});

it("caps repeated technical task signatures by max_attempts without blocking new repair rounds", async () => {
    const env = await setupClaimedOperation("build", "w-budget", "Build a list");
    const { db, ctx, op } = env;
    const spec = {
        role: "engineer" as const,
        kind: "implement",
        title: "Implement Application Changes",
        goal: "write files",
    };
    try {
        for (let round = 1; round <= 3; round += 1) {
            await expect(
                runTrackedRoleTask(db, ctx, spec, async () => {
                    throw new Error("simulated worker crash");
                }),
            ).rejects.toThrow("simulated worker crash");
        }
        await expect(runTrackedRoleTask(db, ctx, spec, async () => "done")).rejects.toMatchObject({
            code: "BUDGET_EXCEEDED",
        });
        const tasks = await db.select().from(agentTasks).where(eq(agentTasks.runId, op));
        const implementTasks = tasks.filter((task) => task.kind === "implement");
        expect(implementTasks.map((task) => task.attemptCount).sort()).toEqual([1, 2, 3]);
        expect(implementTasks).toHaveLength(3);
        await runTrackedRoleTask(
            db,
            ctx,
            {
                role: "engineer",
                kind: "repair",
                title: "Repair Build Round 1",
                goal: "fix build",
            },
            async () => "fixed",
        );
        const repairTasks = (
            await db.select().from(agentTasks).where(eq(agentTasks.runId, op))
        ).filter((task) => task.kind === "repair");
        expect(repairTasks).toHaveLength(1);
        expect(repairTasks[0]?.attemptCount).toBe(1);
        for (let index = 0; index < 4; index += 1) {
            await runTrackedRoleTask(
                db,
                ctx,
                {
                    role: "product_manager",
                    kind: "plan",
                    title: "Requirements & Implementation Plan",
                    goal: "clarification continuation",
                },
                async () => "succeeded",
            );
        }
        const planTasks = (
            await db.select().from(agentTasks).where(eq(agentTasks.runId, op))
        ).filter((task) => task.kind === "plan");
        expect(planTasks.every((task) => task.attemptCount === 1)).toBe(true);
    } finally {
        await env.cleanup();
    }
});

it("records interrupted model usage once and settles late reported usage without double counting", async () => {
    const workerId = "w-usage";
    const env = await setupClaimedOperation("plan", workerId, "Plan budget accounting");
    const { db, ctx, op, insertRunningTask } = env;
    try {
        const { task, execution } = await insertRunningTask("product_manager", "plan");
        const base = buildDefaultModelProfile(fx.env);
        const endpoint = base.endpoints[base.routing.planning]!;
        const settle = await trackModelAttempt({
            db,
            ctx,
            purpose: "planning",
            taskId: task.id,
            executionId: execution.id,
        })(endpoint, { estimatedTokens: 1_000, outputReserve: 200 });
        await db
            .update(agentExecutions)
            .set({ leaseExpiresAt: new Date(0) })
            .where(eq(agentExecutions.id, execution.id));
        await db
            .update(projectOperations)
            .set({ workerLeaseExpiresAt: new Date(0) })
            .where(eq(projectOperations.id, op));
        await recoverExpiredExecutions(db, new Date());
        await recoverExpiredExecutions(db, new Date());
        const [summaryAfterRecovery] = await db
            .select()
            .from(operationUsageSummaries)
            .where(eq(operationUsageSummaries.operationId, op));
        expect(summaryAfterRecovery).toMatchObject({
            requestCount: 1,
            failedRequestCount: 1,
            hasPendingReconciliation: true,
        });
        const [closedRequest] = await db
            .select()
            .from(modelRequests)
            .where(eq(modelRequests.operationId, op));
        expect(closedRequest?.status).toBe("timeout");
        expect(closedRequest?.errorCode).toBe("EXECUTION_INTERRUPTED");

        const lateResult = {
            endpointId: endpoint.id,
            modelName: endpoint.modelName,
            text: "late result",
            reasoningText: "",
            toolCalls: [],
            finishReason: "stop" as const,
            attempts: 1,
            usage: {
                total_input_tokens: 1_500,
                uncached_input_tokens: 1_200,
                cache_read_tokens: 300,
                cache_write_tokens: 0,
                output_tokens: 120,
                reasoning_tokens: null,
                usage_source: "reported" as const,
                cost_usd: 0.0042,
                pricing_snapshot: endpoint.pricingPerMillion,
            },
        };
        await settle(lateResult);
        await settle(lateResult);
        const [summaryAfterLateSettle] = await db
            .select()
            .from(operationUsageSummaries)
            .where(eq(operationUsageSummaries.operationId, op));
        expect(summaryAfterLateSettle?.requestCount).toBe(1);
        expect(summaryAfterLateSettle?.failedRequestCount).toBe(1);
        expect(summaryAfterLateSettle?.totalInputTokens).toBe(1_500n);
        expect(Number(summaryAfterLateSettle?.totalCost)).toBeCloseTo(0.0042, 8);
        expect(summaryAfterLateSettle?.hasPendingReconciliation).toBe(false);
        const [reservation] = await db
            .select()
            .from(usageReservations)
            .where(eq(usageReservations.operationId, op));
        expect(reservation?.status).toBe("settled");
    } finally {
        await env.cleanup();
    }
});

it("refuses automatic build retry when a failed sandbox write is newer than the snapshot", async () => {
    const workerId = "w-watermark";
    const env = await setupClaimedOperation("build", workerId, "Build a list");
    const { db, ctx, op, insertRunningTask } = env;
    const provider = new InMemorySandboxProvider();
    const sandbox = await provider.provision({
        name: "watermark-test",
        kind: "build",
        image: "test",
    });
    await prepareSandboxWorkspace(
        provider,
        sandbox.id,
        [{ path: "src/list.ts", content: "export const list = [];" }],
        "/workspace",
    );
    const deps = { db, env: fx.env };
    try {
        const { task, execution } = await insertRunningTask("engineer", "implement");
        await saveWorkspaceCheckpoint(
            deps,
            ctx,
            { provider, id: sandbox.id, root: "/workspace" },
            execution.id,
        );
        await db.insert(agentToolCalls).values({
            publicId: nanoid(),
            operationId: op,
            taskId: task.id,
            executionId: execution.id,
            sequence: 1,
            toolName: "fs_write_file",
            status: "failed",
            sideEffectLevel: "sandbox_write",
            sanitizedArgs: { path: "src/list.ts" },
            errorCode: "SANDBOX_WRITE_FAILED",
            updatedAt: new Date(Date.now() + 60_000),
        });
        await db
            .update(agentExecutions)
            .set({ leaseExpiresAt: new Date(0) })
            .where(eq(agentExecutions.id, execution.id));
        await db
            .update(projectOperations)
            .set({ workerLeaseExpiresAt: new Date(0) })
            .where(eq(projectOperations.id, op));
        await recoverExpiredExecutions(db);
        const [operation] = await db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, op));
        expect(operation?.status).toBe("failed");
    } finally {
        await env.cleanup();
        await releaseFinishedWorkspaceCheckpoints(deps, ctx);
        await provider.terminate(sandbox.id);
    }
});

function createOverflowLoopInput(
    env: Awaited<ReturnType<typeof setupClaimedOperation>>,
    taskId: bigint,
    executionId: bigint,
    adapter: ModelProviderAdapter,
) {
    const gateway = new ModelGateway(buildDefaultModelProfile(fx.env), adapter, { maxRetries: 0 });
    return {
        db: env.db,
        ctx: env.ctx,
        gateway,
        toolCtx: {
            db: env.db,
            sandboxProvider: new InMemorySandboxProvider(),
            sandboxId: "overflow-test",
            workspaceRoot: "/workspace",
            lockedPaths: new Set<string>(),
            mode: "plan" as const,
            role: "product_manager" as const,
            projectId: env.ctx.project.id,
            operationId: env.op,
            runId: env.ctx.run.operationId,
            taskId,
            executionId,
        },
        mode: "plan" as const,
        role: "product_manager" as const,
        maxTurns: 3,
        messagesList: [
            { role: "system" as const, content: [{ type: "text" as const, text: "System rules" }] },
            {
                role: "user" as const,
                preserveInContext: true,
                content: [{ type: "text" as const, text: "Original goal" }],
            },
            {
                role: "assistant" as const,
                content: [{ type: "text" as const, text: "old detail ".repeat(4_000) }],
            },
        ],
        breaker: new CircuitBreakerTracker({ maxRepairRounds: 2 }),
    };
}

function summaryAdapterChunk() {
    return {
        type: "text_delta" as const,
        text: '{"notes":["Continue from compacted state."],"unresolved_issues":[]}',
    };
}

it("forces one compaction retry on provider overflow and recovers on the next attempt", async () => {
    const workerId = "w-overflow-retry";
    const env = await setupClaimedOperation("plan", workerId, "Overflow retry");
    const { task, execution } = await env.insertRunningTask("product_manager", "plan");
    let mainCalls = 0;
    const adapter: ModelProviderAdapter = {
        async *streamChat(_endpoint, request) {
            if (request.purpose === "summarization") {
                yield summaryAdapterChunk();
                yield { type: "done", finishReason: "stop" };
                return;
            }
            mainCalls += 1;
            if (mainCalls === 1) {
                throw new ProviderRequestError({
                    statusCode: 400,
                    retryable: false,
                    contextOverflow: true,
                    message: "Upstream provider HTTP 400",
                });
            }
            yield { type: "text_delta", text: "Recovered answer" };
            yield { type: "done", finishReason: "stop" };
        },
    };
    try {
        const result = await runModelToolLoop(
            createOverflowLoopInput(env, task.id, execution.id, adapter),
        );
        expect(result.finalText).toBe("Recovered answer");
        expect(result.abortErrorCode).toBeUndefined();
        expect(mainCalls).toBe(2);
    } finally {
        await env.cleanup();
    }
});

it("stops after one forced compaction when the provider overflow persists", async () => {
    const workerId = "w-overflow-persist";
    const env = await setupClaimedOperation("plan", workerId, "Persistent overflow");
    const { task, execution } = await env.insertRunningTask("product_manager", "plan");
    let mainCalls = 0;
    const adapter: ModelProviderAdapter = {
        async *streamChat(_endpoint, request) {
            if (request.purpose === "summarization") {
                yield summaryAdapterChunk();
                yield { type: "done", finishReason: "stop" };
                return;
            }
            mainCalls += 1;
            throw new ProviderRequestError({
                statusCode: 400,
                retryable: false,
                contextOverflow: true,
                message: "Upstream provider HTTP 400",
            });
        },
    };
    try {
        await expect(
            runModelToolLoop(createOverflowLoopInput(env, task.id, execution.id, adapter)),
        ).rejects.toMatchObject({ contextOverflow: true });
        expect(mainCalls).toBe(2);
    } finally {
        await env.cleanup();
    }
});

it("treats finish_reason length as a failed model turn instead of a successful completion", async () => {
    const workerId = "w-length-fail";
    const env = await setupClaimedOperation("plan", workerId, "Length truncation");
    const { task, execution } = await env.insertRunningTask("product_manager", "plan");
    let mainCalls = 0;
    const adapter: ModelProviderAdapter = {
        async *streamChat() {
            mainCalls += 1;
            yield { type: "text_delta", text: "Truncated partial text" };
            yield { type: "done", finishReason: "length" };
        },
    };
    try {
        await expect(
            runModelToolLoop(createOverflowLoopInput(env, task.id, execution.id, adapter)),
        ).rejects.toMatchObject({ operationErrorCode: "STREAM_INTERRUPTED" });
        expect(mainCalls).toBe(1);
        const [request] = await env.db
            .select()
            .from(modelRequests)
            .where(eq(modelRequests.operationId, env.op));
        expect(request?.status).toBe("failed");
    } finally {
        await env.cleanup();
    }
});

it("keeps the active epoch unchanged when the summary model returns invalid JSON", async () => {
    const workerId = "w-invalid-summary";
    const env = await setupClaimedOperation("plan", workerId, "Invalid summary fallback");
    const { task, execution } = await env.insertRunningTask("product_manager", "plan");
    const gateway = new ModelGateway(
        buildDefaultModelProfile(fx.env),
        {
            async *streamChat() {
                yield { type: "text_delta", text: "not valid json" };
                yield { type: "done", finishReason: "stop" };
            },
        },
        { maxRetries: 0 },
    );
    const scope = {
        db: env.db,
        ctx: env.ctx,
        gateway,
        taskId: task.id,
        executionId: execution.id,
    };
    const state = await openContextEpoch(scope, {
        purpose: "planning",
        tools: [],
        messages: [],
    });
    const messages: Parameters<typeof compactContextEpoch>[2]["messages"] = [
        { role: "system", content: [{ type: "text", text: "System" }] },
        { role: "assistant", content: [{ type: "text", text: "old work ".repeat(3_000) }] },
        { role: "user", content: [{ type: "text", text: "latest" }] },
    ];
    try {
        const compacted = await compactContextEpoch(
            scope,
            state,
            { messages, tools: [], purpose: "planning" },
            1,
        );
        expect(compacted).toBeNull();
        const rows = await env.db
            .select()
            .from(agentContextCheckpoints)
            .where(eq(agentContextCheckpoints.operationId, env.op));
        expect(rows).toHaveLength(0);
        const invalidArrayGateway = new ModelGateway(
            buildDefaultModelProfile(fx.env),
            {
                async *streamChat() {
                    yield { type: "text_delta", text: '{"notes":[123],"unresolved_issues":[]}' };
                    yield { type: "done", finishReason: "stop" };
                },
            },
            { maxRetries: 0 },
        );
        const invalidArray = await compactContextEpoch(
            { ...scope, gateway: invalidArrayGateway },
            state,
            { messages, tools: [], purpose: "planning" },
            1,
        );
        expect(invalidArray).toBeNull();
        const epochRows = await env.db
            .select()
            .from(agentContextEpochs)
            .where(eq(agentContextEpochs.executionId, execution.id));
        expect(epochRows).toHaveLength(1);
        expect(epochRows[0]?.status).toBe("active");
    } finally {
        await env.cleanup();
    }
});

it("returns only merged steer messages that have not yet been journaled across epochs", async () => {
    const env = await setupClaimedOperation("plan", "w-steer-recovery", "Steer after crash");
    const { db, ctx, op } = env;
    try {
        const { execution } = await env.insertRunningTask("product_manager", "plan");
        const [epoch] = await db
            .insert(agentContextEpochs)
            .values({
                projectId: ctx.project.id,
                runId: ctx.run.operationId,
                executionId: execution.id,
                epochNumber: 1,
                prefixDigest: "a".repeat(64),
                modelProvider: "test",
                modelName: "test",
            })
            .returning();
        await db.insert(operationInstructions).values({
            publicId: nanoid(),
            projectId: ctx.project.id,
            operationId: op,
            conversationId: ctx.conversation.id,
            messageId: ctx.run.inputMessageId,
            clientSubmitId: nanoid(),
            deliveryMode: "steer",
            status: "merged",
        });
        expect(await loadUnjournaledMergedSteerTexts(db, ctx)).toEqual(["Steer after crash"]);
        await db.insert(agentMessages).values({
            projectId: ctx.project.id,
            operationId: op,
            executionId: execution.id,
            epochId: epoch!.id,
            sequence: 1,
            role: "user",
            contentBlocks: [{ type: "text", text: "Steer after crash" }],
        });
        expect(await loadUnjournaledMergedSteerTexts(db, ctx)).toEqual([]);
    } finally {
        await env.cleanup();
    }
});
