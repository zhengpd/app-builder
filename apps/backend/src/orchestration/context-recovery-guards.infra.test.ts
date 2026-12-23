import { nanoid } from "nanoid";
import { and, eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { ModelGateway, type ModelProviderAdapter } from "../agents/model-gateway.js";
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
    agentExecutions,
    agentTasks,
    agentToolCalls,
    operationUsageSummaries,
    projectOperations,
    usageReservations,
} from "../infrastructure/db/schema/index.js";
import { InMemorySandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";
import {
    appendContextJournal,
    compactContextEpoch,
    loadRecoveredContextNotes,
    openContextEpoch,
} from "./context-epoch.js";
import { recoverExpiredExecutions } from "./expired-execution-recovery.js";
import { trackModelAttempt } from "./model-attempt-ledger.js";
import { loadOperationContext } from "./operation-loop.js";
import { transitionOperationStatus, buildDefaultModelProfile } from "./orchestration-helpers.js";
import { finalizeClarificationRequest } from "./delivery-approval-helper.js";
import { ExecutionLeaseLost } from "./execution-fence.js";
import { maybeAppendArchitectBrief } from "./role-orchestrator.js";
import { executeToolCall, handleToolResultRead } from "./tool-executor.js";
import type { ToolExecutionContext } from "./tool-executor.js";
import type { ModelCompletionResult } from "../agents/model-gateway.js";

registerU0aLifecycle();

async function setupGuardOp(workerId: string, prompt: string, mode: "plan" | "build") {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", { prompt, mode });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data;
    const db = fx.dbClient.db;
    const base = await loadOperationContext(db, projectId, operationId);
    const lease = new Date(Date.now() + 60_000);
    await db
        .update(projectOperations)
        .set({
            status: "running",
            finishedAt: null,
            workerId,
            workerLeaseExpiresAt: lease,
        })
        .where(eq(projectOperations.id, base!.operation.id));
    const ctx = (await loadOperationContext(db, projectId, operationId))!;
    const op = ctx.operation.id;
    const insertRunning = async () => {
        const [task] = await db
            .insert(agentTasks)
            .values({
                publicId: nanoid(),
                projectId: ctx.project.id,
                runId: ctx.run.operationId,
                role: mode === "plan" ? "product_manager" : "engineer",
                kind: mode === "plan" ? "plan" : "implement",
                title: `${mode} work`,
                goal: "test",
                status: "running",
                inputRevision: ctx.operation.inputRevision,
                attemptCount: 1,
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
                leaseExpiresAt: lease,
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
    return { db, ctx: { ...ctx, workerId }, op, insertRunning, cleanup };
}

function reportedResult(
    endpoint: ReturnType<typeof buildDefaultModelProfile>["endpoints"][string],
    cost: number,
    tokens: number,
): ModelCompletionResult {
    return {
        endpointId: endpoint.id,
        modelName: endpoint.modelName,
        text: "ok",
        reasoningText: "",
        toolCalls: [],
        finishReason: "stop",
        attempts: 1,
        usage: {
            total_input_tokens: tokens,
            uncached_input_tokens: tokens,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            output_tokens: 10,
            reasoning_tokens: null,
            usage_source: "reported",
            cost_usd: cost,
            pricing_snapshot: endpoint.pricingPerMillion,
        },
    };
}

it("settles concurrent late reported usage without double counts or stale pending flags", async () => {
    const env = await setupGuardOp("w-concurrent-settle", "Concurrent usage settle", "plan");
    const { db, ctx, op, insertRunning } = env;
    try {
        const { task, execution } = await insertRunning();
        const profile = buildDefaultModelProfile(fx.env);
        const ep = profile.endpoints[profile.routing.planning]!;
        const tracker = trackModelAttempt({
            db,
            ctx,
            purpose: "planning",
            taskId: task.id,
            executionId: execution.id,
        });
        const settleA = await tracker(ep, { estimatedTokens: 500, outputReserve: 100 });
        const settleB = await tracker(ep, { estimatedTokens: 600, outputReserve: 100 });
        await db
            .update(agentExecutions)
            .set({ leaseExpiresAt: new Date(0) })
            .where(eq(agentExecutions.id, execution.id));
        await db
            .update(projectOperations)
            .set({ workerLeaseExpiresAt: new Date(0) })
            .where(eq(projectOperations.id, op));
        await recoverExpiredExecutions(db, new Date());
        await Promise.all([
            settleA(reportedResult(ep, 0.001, 1_000)),
            settleB(reportedResult(ep, 0.002, 2_000)),
        ]);
        const [summary] = await db
            .select()
            .from(operationUsageSummaries)
            .where(eq(operationUsageSummaries.operationId, op));
        expect(summary).toMatchObject({
            requestCount: 2,
            failedRequestCount: 2,
            totalInputTokens: 3_000n,
            hasPendingReconciliation: false,
            hasUnknownUsage: false,
        });
        expect(Number(summary?.totalCost)).toBeCloseTo(0.003, 8);
        const reservations = await db
            .select()
            .from(usageReservations)
            .where(eq(usageReservations.operationId, op));
        expect(reservations.every((r) => r.status === "settled")).toBe(true);
    } finally {
        await env.cleanup();
    }
});

it("rethrows auxiliary brief task budget exhaustion instead of swallowing it", async () => {
    const env = await setupGuardOp(
        "w-brief-budget",
        "Build database schema auth login system",
        "plan",
    );
    const { db, ctx, op } = env;
    try {
        for (let attempt = 1; attempt <= 3; attempt += 1) {
            await db.insert(agentTasks).values({
                publicId: nanoid(),
                projectId: ctx.project.id,
                runId: ctx.run.operationId,
                role: "architect",
                kind: "design_architecture",
                title: "Architecture & Data Contract Review",
                goal: "brief",
                status: "failed",
                inputRevision: ctx.operation.inputRevision,
                attemptCount: attempt,
            });
        }
        const gateway = new ModelGateway(buildDefaultModelProfile(fx.env), {
            async *streamChat() {
                yield { type: "text_delta", text: "brief" };
                yield { type: "done", finishReason: "stop" };
            },
        });
        await expect(maybeAppendArchitectBrief(db, ctx, gateway, [])).rejects.toMatchObject({
            code: "BUDGET_EXCEEDED",
        });
        expect(op).toBe(ctx.operation.id);
    } finally {
        await env.cleanup();
    }
});

it("merges cross-execution facts and repairs fenced long notes into a non-assistant summary block", async () => {
    const env = await setupGuardOp("w-cross-facts", "Cross execution facts", "build");
    const { db, ctx, op, insertRunning } = env;
    try {
        const e1 = await insertRunning();
        await db
            .update(agentExecutions)
            .set({ status: "succeeded" })
            .where(eq(agentExecutions.id, e1.execution.id));
        await db.insert(agentToolCalls).values({
            publicId: nanoid(),
            operationId: op,
            taskId: e1.task.id,
            executionId: e1.execution.id,
            sequence: 1,
            toolName: "fs_write_file",
            status: "succeeded",
            sideEffectLevel: "sandbox_write",
            sanitizedArgs: { path: "src/from-e1.ts" },
        });
        const e2 = await insertRunning();
        const adapter: ModelProviderAdapter = {
            async *streamChat() {
                yield {
                    type: "text_delta",
                    text:
                        "```json\n" +
                        JSON.stringify({
                            notes: ["x".repeat(600)],
                            unresolved_issues: [],
                            extra: 1,
                        }) +
                        "\n```",
                };
                yield { type: "done", finishReason: "stop" };
            },
        };
        const gateway = new ModelGateway(buildDefaultModelProfile(fx.env), adapter, {
            maxRetries: 0,
        });
        const scope = { db, ctx, gateway, taskId: e2.task.id, executionId: e2.execution.id };
        const messages = [
            { role: "system" as const, content: [{ type: "text" as const, text: "System" }] },
            {
                role: "user" as const,
                preserveInContext: true,
                content: [{ type: "text" as const, text: "Goal" }],
            },
            {
                role: "assistant" as const,
                content: [{ type: "text" as const, text: "old details ".repeat(4_000) }],
            },
            { role: "user" as const, content: [{ type: "text" as const, text: "next" }] },
        ];
        const state = await openContextEpoch(scope, { purpose: "coding", tools: [], messages });
        await appendContextJournal(db, scope, state, messages, 0);
        const compacted = await compactContextEpoch(
            scope,
            state,
            { messages, tools: [], purpose: "coding" },
            1,
        );
        expect(compacted).not.toBeNull();
        const roles = compacted!.messages.map((m) => m.role);
        expect(
            roles.some((r, i) => i > 0 && r === "assistant" && roles[i - 1] === "assistant"),
        ).toBe(false);
        const [cp] = await db
            .select()
            .from(agentContextCheckpoints)
            .where(eq(agentContextCheckpoints.operationId, op));
        const payload = cp?.summaryPayload as Record<string, unknown>;
        expect(payload.modified_files).toContain("src/from-e1.ts");
        expect(cp?.coveredThroughSequence).toBeGreaterThan(0);
        expect((payload.notes as string[])[0]?.length).toBeLessThanOrEqual(550);
        expect(await loadRecoveredContextNotes(db, ctx)).not.toHaveLength(0);
    } finally {
        await env.cleanup();
    }
});

it("externalizes raw tracked tool output verbatim, keeps DB preview redacted, and pages losslessly", async () => {
    const env = await setupGuardOp("w-externalize", "Large tool externalization", "build");
    const { db, ctx, op, insertRunning } = env;
    const provider = new InMemorySandboxProvider();
    const sandbox = await provider.provision({ name: "ext-test", kind: "build", image: "test" });
    try {
        const { task, execution } = await insertRunning();
        const objectStore = createLocalObjectStore(fx.env.AB_DATA_ROOT);
        const toolCtx: ToolExecutionContext = {
            db,
            sandboxProvider: provider,
            sandboxId: sandbox.id,
            workspaceRoot: "/workspace",
            lockedPaths: new Set<string>(),
            mode: "build",
            role: "engineer",
            projectId: ctx.project.id,
            operationId: op,
            runId: ctx.run.operationId,
            taskId: task.id,
            executionId: execution.id,
            objectStore,
        };
        const body = `api_key=sk-live-secret\n${Array.from({ length: 100 }, () => "秘密".repeat(70)).join("\n")}`;
        const write = await executeToolCall(toolCtx, {
            id: "call-write",
            name: "fs_write_file",
            argumentsJson: JSON.stringify({ path: "src/big.txt", content: body }),
            parsedArguments: { path: "src/big.txt", content: body },
        });
        expect(write.ok).toBe(true);
        const read = await executeToolCall(toolCtx, {
            id: "call-read",
            name: "repo_read_file",
            argumentsJson: JSON.stringify({ path: "src/big.txt" }),
            parsedArguments: { path: "src/big.txt" },
        });
        expect(read.ok).toBe(true);
        expect(Buffer.byteLength(read.output, "utf8")).toBeLessThanOrEqual(16 * 1024);
        expect(read.output).toContain("api_key=sk-live-secret");
        expect(read.output).not.toContain("[redacted]");
        const [callRow] = await db
            .select()
            .from(agentToolCalls)
            .where(
                and(
                    eq(agentToolCalls.operationId, op),
                    eq(agentToolCalls.toolName, "repo_read_file"),
                ),
            );
        expect(callRow?.resultObjectKey).toBeTruthy();
        expect(JSON.stringify(callRow?.resultSummary ?? {})).not.toContain("sk-live-secret");
        const fullRaw = (await objectStore.get(callRow!.resultObjectKey!))!.toString("utf8");
        expect(fullRaw).toBe(body);

        let offset = 0;
        let rebuilt = "";
        for (let page = 0; page < 20; page += 1) {
            const res = await handleToolResultRead(toolCtx, {
                resultObjectKey: callRow!.resultObjectKey!,
                offset,
                limit: 6_000,
            });
            expect(res.ok).toBe(true);
            const parsed = JSON.parse(res.output);
            rebuilt += parsed.content;
            if (parsed.nextOffset === null) break;
            expect(parsed.nextOffset).toBe(offset + parsed.content.length);
            offset = parsed.nextOffset;
        }
        expect(rebuilt).toBe(body);

        const fallbackStore = {
            ...objectStore,
            put: async () => {
                throw new Error("disk full");
            },
        };
        const fallback = await executeToolCall(
            { ...toolCtx, objectStore: fallbackStore },
            {
                id: "call-read-2",
                name: "repo_read_file",
                argumentsJson: JSON.stringify({ path: "src/big.txt" }),
                parsedArguments: { path: "src/big.txt" },
            },
        );
        expect(fallback.ok).toBe(true);
        expect(Buffer.byteLength(fallback.output, "utf8")).toBeLessThanOrEqual(16 * 1024);
        expect(fallback.output).toContain("api_key=sk-live-secret");
    } finally {
        await env.cleanup();
        await provider.terminate(sandbox.id);
    }
});

it("never overwrites a terminal operation with a conditional worker failure transition", async () => {
    const env = await setupGuardOp("w-terminal-guard", "Terminal transition guard", "plan");
    const { db, ctx, op } = env;
    try {
        await db
            .update(projectOperations)
            .set({ status: "succeeded", finishedAt: new Date() })
            .where(eq(projectOperations.id, op));
        const moved = await transitionOperationStatus(db, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: op,
            operationPublicId: ctx.operation.publicId,
            kind: ctx.operation.kind,
            status: "failed",
            phase: null,
            errorCode: "INTERNAL_ERROR",
            markFinished: true,
            expectedStatus: "running",
            expectedWorkerId: "w-terminal-guard",
        });
        expect(moved).toBe(false);
        const [row] = await db.select().from(projectOperations).where(eq(projectOperations.id, op));
        expect(row?.status).toBe("succeeded");
    } finally {
        await env.cleanup();
    }
});

it("throws lease-lost instead of overwriting a concurrent pausing state in HITL finalize", async () => {
    const workerId = "w-hitl-pausing";
    const env = await setupGuardOp(workerId, "HITL pausing race", "plan");
    const { db, ctx, op } = env;
    try {
        await db
            .update(projectOperations)
            .set({ status: "pausing" })
            .where(eq(projectOperations.id, op));
        const pausedCtx = await loadOperationContext(
            db,
            ctx.project.publicId,
            ctx.operation.publicId,
        );
        await expect(
            finalizeClarificationRequest(
                db,
                { ...pausedCtx!, workerId },
                {
                    stopped: false,
                    finalText: "Which database?",
                    finished: {
                        kind: "clarification",
                        summary: "Which database?",
                    },
                },
            ),
        ).rejects.toBeInstanceOf(ExecutionLeaseLost);
        const [row] = await db.select().from(projectOperations).where(eq(projectOperations.id, op));
        expect(row?.status).toBe("pausing");
    } finally {
        await env.cleanup();
    }
});
