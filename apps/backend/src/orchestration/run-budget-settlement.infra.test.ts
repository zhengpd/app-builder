import { nanoid } from "nanoid";
import { AppError } from "../domains/errors.js";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import {
    DeepSeekOpenAiCompatibleAdapter,
    MockModelProviderAdapter,
    ModelGateway,
    normalizeModelUsage,
} from "../agents/model-gateway.js";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    post,
    registerU0aLifecycle,
    state,
} from "../api/u0a-infra-fixtures.js";
import {
    modelRequests,
    operationUsageSummaries,
    projectOperations,
    projects,
    usageReservations,
    verificationResults,
    verificationRuns,
} from "../infrastructure/db/schema/index.js";
import { LocalDockerSandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { trackModelAttempt } from "./model-attempt-ledger.js";
import {
    closeTerminalInFlightModelRequests,
    recoverExpiredExecutions,
} from "./expired-execution-recovery.js";
import { runAuxiliaryRoleBrief, runTrackedRoleTask } from "./role-orchestrator.js";

import { agentExecutions, agentTasks } from "../infrastructure/db/schema/index.js";
import { loadOperationContext } from "./operation-loop.js";
import { executeAgentOperation } from "./operation-runner.js";
import { readRunUsage } from "./model-attempt-ledger.js";
import { newRunBudget, type RunBudgetSnapshot } from "./run-budget.js";
import { buildDefaultModelProfile } from "./orchestration-helpers.js";

registerU0aLifecycle();

async function setupRun(kind: "plan" | "build", budget: RunBudgetSnapshot) {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    const cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    state.cookie = cookie;
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", {
        prompt: `Ledger test ${nanoid(4)}`,
        mode: kind,
    });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data as {
        projectId: string;
        operationId: string;
    };
    const db = fx.dbClient.db;
    const loaded = await loadOperationContext(db, projectId, operationId);
    const workerId = `worker-${nanoid(6)}`;
    await db
        .update(projectOperations)
        .set({
            status: "running",
            workerId,
            workerLeaseExpiresAt: new Date(Date.now() + 120_000),
            budgetSnapshot: budget,
        })
        .where(eq(projectOperations.id, loaded!.operation.id));
    const ctx = { ...(await loadOperationContext(db, projectId, operationId))!, workerId };
    return { db, ctx, projectId, operationId, cookie };
}

function reportedResult(
    endpoint: Parameters<typeof normalizeModelUsage>[1],
    usageInput: { prompt_tokens: number; completion_tokens: number },
) {
    return {
        endpointId: "ep",
        modelName: "model",
        text: "late ok",
        reasoningText: "",
        toolCalls: [],
        finishReason: "stop" as const,
        usage: normalizeModelUsage(usageInput, endpoint),
        attempts: 1,
    };
}

it("settles late reported usage from ordinary pending_reconciliation idempotently", async () => {
    const budget = { ...newRunBudget(fx.env, "build"), max_cost: 50 };
    const { db, ctx } = await setupRun("build", budget);
    const profile = buildDefaultModelProfile(fx.env);
    const endpoint = profile.endpoints[profile.routing.coding]!;
    const attempt = trackModelAttempt({ db, ctx, purpose: "coding" });
    const settle = await attempt(endpoint, { estimatedTokens: 100, outputReserve: 50 });
    await settle(null, new Error("mid-stream socket drop"));

    const pendingBefore = await readRunUsage(db, ctx.operation.id);
    expect(pendingBefore.cost).toBeGreaterThan(0);
    const late = reportedResult(endpoint.pricingPerMillion, {
        prompt_tokens: 2_000,
        completion_tokens: 100,
    });
    await settle(late);

    const settledUsage = await readRunUsage(db, ctx.operation.id);
    expect(settledUsage.cost).toBeCloseTo(late.usage.cost_usd, 7);
    const [summary] = await db
        .select()
        .from(operationUsageSummaries)
        .where(eq(operationUsageSummaries.operationId, ctx.operation.id));
    expect(summary?.hasPendingReconciliation).toBe(false);

    await settle(late);
    const afterDuplicate = await readRunUsage(db, ctx.operation.id);
    expect(afterDuplicate.cost).toBeCloseTo(settledUsage.cost, 8);
});

it("distinguishes undispatched failures from ambiguous network errors in the ledger", async () => {
    const budget = { ...newRunBudget(fx.env, "plan"), max_cost: 10 };
    const { db, ctx } = await setupRun("plan", budget);
    const profile = buildDefaultModelProfile(fx.env);
    let fetchCalls = 0;
    const makeGateway = (fetchFn: typeof fetch, apiKey?: string) =>
        new ModelGateway(
            profile,
            new DeepSeekOpenAiCompatibleAdapter({
                fetchFn,
                resolveApiKey: () => apiKey,
            }),
            { maxRetries: 0 },
        );
    const track = trackModelAttempt({ db, ctx, purpose: "planning" });

    await expect(
        makeGateway(
            (async () => {
                fetchCalls += 1;
                return new Response("x");
            }) as typeof fetch,
            undefined,
        ).complete({
            purpose: "planning",
            messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            trackAttempt: track,
        }),
    ).rejects.toBeDefined();

    const refusedFetch = (async () => {
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }) as unknown as typeof fetch;
    await expect(
        makeGateway(refusedFetch, "key").complete({
            purpose: "planning",
            messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            trackAttempt: track,
        }),
    ).rejects.toBeDefined();

    const resetFetch = (async () => {
        throw Object.assign(new TypeError("socket hang up"), { cause: { code: "ECONNRESET" } });
    }) as unknown as typeof fetch;
    await expect(
        makeGateway(resetFetch, "key").complete({
            purpose: "planning",
            messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            trackAttempt: track,
        }),
    ).rejects.toBeDefined();

    expect(fetchCalls).toBe(0);
    const requests = await db
        .select()
        .from(modelRequests)
        .where(eq(modelRequests.operationId, ctx.operation.id));
    expect(requests.map((r) => r.errorCode).sort()).toEqual([
        "REQUEST_NOT_DISPATCHED",
        "REQUEST_NOT_DISPATCHED",
        "STREAM_INTERRUPTED",
    ]);
    const usage = await readRunUsage(db, ctx.operation.id);
    expect(usage.requests).toBe(1);
    expect(usage.cost).toBeGreaterThan(0);
});

it("closes leftover in-flight rows on terminal sweep and still allows one late settlement", async () => {
    const budget = { ...newRunBudget(fx.env, "build"), max_cost: 50 };
    const { db, ctx } = await setupRun("build", budget);
    const profile = buildDefaultModelProfile(fx.env);
    const endpoint = profile.endpoints[profile.routing.coding]!;
    const settle = await trackModelAttempt({ db, ctx, purpose: "coding" })(endpoint, {
        estimatedTokens: 100,
        outputReserve: 50,
    });

    await closeTerminalInFlightModelRequests(db, ctx.operation.id, "build");
    const swept = await db
        .select()
        .from(usageReservations)
        .where(eq(usageReservations.operationId, ctx.operation.id));
    expect(swept.filter((r) => r.status === "pending_reconciliation")).toHaveLength(1);
    const [summary] = await db
        .select()
        .from(operationUsageSummaries)
        .where(eq(operationUsageSummaries.operationId, ctx.operation.id));
    expect(summary?.requestCount).toBe(1);

    const late = reportedResult(endpoint.pricingPerMillion, {
        prompt_tokens: 1_500,
        completion_tokens: 60,
    });
    await settle(late);
    const [after] = await db
        .select()
        .from(operationUsageSummaries)
        .where(eq(operationUsageSummaries.operationId, ctx.operation.id));
    expect(after?.requestCount).toBe(1);
    expect(after?.hasPendingReconciliation).toBe(false);
});

it("records inconclusive non-passing QA items when Engineer budget exhausts before finish_build", async () => {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    const cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    state.cookie = cookie;
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", {
        mode: "build",
        prompt: "Build a tiny inventory board.",
    });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data as {
        projectId: string;
        operationId: string;
    };
    const db = fx.dbClient.db;

    let codingCalls = 0;
    const adapter = new MockModelProviderAdapter((_ep, request) => {
        if (request.purpose !== "coding") {
            return [
                { type: "text_delta", text: "Brief" },
                { type: "usage", usage: { prompt_tokens: 5, completion_tokens: 2 } },
                { type: "done", finishReason: "stop" as const },
            ];
        }
        codingCalls += 1;
        return [
            {
                type: "tool_call_delta" as const,
                index: 0,
                id: `w-${codingCalls}`,
                name: "fs_write_file",
                argumentsDelta: JSON.stringify({
                    path: "src/web/App.tsx",
                    content: "export function App() { return <div>partial</div>; }\n",
                }),
            },
            {
                type: "usage" as const,
                usage: { prompt_tokens: 20_000_000, completion_tokens: 2_000_000 },
            },
            { type: "done" as const, finishReason: "tool_calls" as const },
        ];
    });
    const gateway = new ModelGateway(buildDefaultModelProfile(fx.env), adapter, { maxRetries: 0 });
    await executeAgentOperation(
        {
            db,
            env: {
                ...fx.env,
                AB_MODEL_ENDPOINTS_JSON: "[]",
                AB_MODEL_ROUTING_JSON: "{}",
                AB_DEFAULT_RUN_MAX_COST_USD: 2,
                AB_DEFAULT_RUN_MAX_DURATION_SECONDS: 120,
                AB_SANDBOX_PROVIDER: "local-docker" as const,
                AB_SANDBOX_IMAGE: "app-builder/sandbox-base:v1",
            },
            logger: fx.app.log,
            sandboxProvider: new LocalDockerSandboxProvider(),
            modelGateway: gateway,
        },
        { projectPublicId: projectId, operationPublicId: operationId },
    );

    const [operation] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    const [project] = await db.select().from(projects).where(eq(projects.publicId, projectId));
    expect(operation?.status).toBe("failed");
    expect(operation?.errorCode).toBe("BUDGET_EXCEEDED");
    expect(project?.currentVersionId).toBeNull();
    expect(codingCalls).toBe(1);

    const runs = await db
        .select()
        .from(verificationRuns)
        .where(eq(verificationRuns.operationId, operation!.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.verdict).toBe("inconclusive");
    expect(runs[0]?.executionStatus).toBe("errored");
    const items = await db
        .select()
        .from(verificationResults)
        .where(eq(verificationResults.verificationRunId, runs[0]!.id));
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(items.every((row) => row.outcome === "not_executed")).toBe(true);

    const [detailResp] = [
        await fx.app.inject({
            method: "GET",
            url: `/api/v1/projects/${projectId}/operations/${operationId}`,
            headers: { cookie },
        }),
    ];
    const detail = detailResp.json().data as {
        latestCandidateId: string | null;
        latestCandidateTreeAvailable?: boolean;
    };
    expect(detail.latestCandidateTreeAvailable).toBe(false);
    expect(detail.latestCandidateId).toBeTruthy();

    const qualityResp = await fx.app.inject({
        method: "GET",
        url: `/api/v1/projects/${projectId}/candidates/${detail.latestCandidateId}/quality`,
        headers: { cookie },
    });
    expect(qualityResp.statusCode).toBe(200);
    const quality = qualityResp.json().data as {
        verdict: string;
        passedCount: number;
        notExecutedCount: number;
    };
    expect(quality.verdict).toBe("inconclusive");
    expect(quality.passedCount).toBe(0);
    expect(quality.notExecutedCount).toBeGreaterThanOrEqual(3);
}, 180_000);

it("falls back only on brief MODEL_CONTEXT_LIMIT and keeps task error codes aligned with Operation", async () => {
    const budget = { ...newRunBudget(fx.env, "build"), max_cost: 50 };
    const { db, ctx } = await setupRun("build", budget);
    const briefError = (reason: string) =>
        new AppError({
            code: "BUDGET_EXCEEDED",
            statusCode: 422,
            message: reason,
            details: { reason },
        });
    const gatewayThrowing = (reason: string) =>
        ({ complete: async () => Promise.reject(briefError(reason)) }) as unknown as ModelGateway;

    await expect(
        runAuxiliaryRoleBrief({
            db,
            ctx,
            gateway: gatewayThrowing("MODEL_CONTEXT_LIMIT"),
            role: "architect",
            purpose: "planning",
            title: "arch",
            instruction: "design",
        }),
    ).resolves.toBeNull();
    await expect(
        runAuxiliaryRoleBrief({
            db,
            ctx,
            gateway: gatewayThrowing("RUN_COST_LIMIT"),
            role: "designer",
            purpose: "designVision",
            title: "design",
            instruction: "style",
        }),
    ).rejects.toMatchObject({ details: { reason: "RUN_COST_LIMIT" } });
    await expect(
        runAuxiliaryRoleBrief({
            db,
            ctx,
            gateway: gatewayThrowing("TASK_ATTEMPT_LIMIT"),
            role: "architect",
            purpose: "planning",
            title: "arch2",
            instruction: "retry",
        }),
    ).rejects.toMatchObject({ details: { reason: "TASK_ATTEMPT_LIMIT" } });

    const failedTasks = (
        await db.select().from(agentTasks).where(eq(agentTasks.projectId, ctx.project.id))
    ).filter((t) => t.status === "failed");
    const failedExecs = (
        await db.select().from(agentExecutions).where(eq(agentExecutions.projectId, ctx.project.id))
    ).filter((e) => e.status === "failed");
    expect(failedTasks.length).toBeGreaterThanOrEqual(3);
    expect(failedTasks.every((t) => t.errorCode === "BUDGET_EXCEEDED")).toBe(true);
    expect(failedExecs.every((e) => e.errorCode === "BUDGET_EXCEEDED")).toBe(true);
});

it("closes the clock inside the succeeded write and closes orphan open clocks on terminal recovery", async () => {
    const budget = { ...newRunBudget(fx.env, "build"), max_cost: 50 };
    const { db, ctx } = await setupRun("build", budget);
    await runTrackedRoleTask(
        db,
        ctx,
        { role: "qa_engineer", kind: "verify", title: "clock seed", goal: "seed" },
        async () => "ok",
    );
    const [anyExec] = await db
        .select()
        .from(agentExecutions)
        .where(eq(agentExecutions.projectId, ctx.project.id))
        .limit(1);
    expect(anyExec).toBeDefined();
    const nowMs = Date.now();
    await db
        .update(agentExecutions)
        .set({
            status: "running",
            leaseExpiresAt: new Date(nowMs - 60_000),
        })
        .where(eq(agentExecutions.id, anyExec!.id));
    await db
        .update(projectOperations)
        .set({
            status: "succeeded",
            finishedAt: new Date(nowMs),
            workerId: null,
            workerLeaseExpiresAt: new Date(nowMs - 60_000),
            budgetSnapshot: { ...budget, elapsed_ms: 1_000, active_since_ms: nowMs - 10_000 },
        })
        .where(eq(projectOperations.id, ctx.operation.id));

    await recoverExpiredExecutions(db, new Date(nowMs));
    const [after] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.id, ctx.operation.id));
    const snap = after?.budgetSnapshot as Record<string, number>;
    expect("active_since_ms" in snap).toBe(false);
    expect(Number(snap.elapsed_ms)).toBeGreaterThanOrEqual(1_000);
}, 60_000);

it("has the generated model_request_id index applied on fresh and upgraded schemas", async () => {
    const rows = await fx.dbClient.db.execute(
        sql`select indexname from pg_indexes where tablename = 'usage_reservations' and indexname = 'idx_usage_reservations_model_request'`,
    );
    expect(rows.rows).toHaveLength(1);
});

it("accounts for intent analysis once without fabricating a role execution", async () => {
    const { db, ctx } = await setupRun("build", newRunBudget(fx.env, "build"));
    const profile = buildDefaultModelProfile(fx.env);
    const endpoint = profile.endpoints[profile.routing.impactAnalysis]!;
    const settle = await trackModelAttempt({ db, ctx, purpose: "impactAnalysis" })(endpoint, {
        estimatedTokens: 200,
        outputReserve: 100,
    });
    const result = reportedResult(endpoint.pricingPerMillion, {
        prompt_tokens: 120,
        completion_tokens: 60,
    });
    await settle(result);
    await settle(result);
    const requests = await db
        .select()
        .from(modelRequests)
        .where(eq(modelRequests.operationId, ctx.operation.id));
    expect(requests).toMatchObject([
        { purpose: "impact_analysis", taskId: null, executionId: null, status: "succeeded" },
    ]);
    expect((await readRunUsage(db, ctx.operation.id)).cost).toBeCloseTo(result.usage.cost_usd, 8);
});
