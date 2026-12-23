import { nanoid } from "nanoid";
import { AppError } from "../domains/errors.js";
import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import {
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
    messages,
    modelRequests,
    verificationResults,
    projectOperations,
    projects,
    verificationRuns,
} from "../infrastructure/db/schema/index.js";
import { LocalDockerSandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import type { SandboxExecOptions } from "../infrastructure/sandbox/sandbox-provider.js";
import { trackModelAttempt } from "./model-attempt-ledger.js";
import { loadOperationContext } from "./operation-loop.js";
import { executeAgentOperation } from "./operation-runner.js";
import { ensureRunBudgetAllowsUnconfirmedWork } from "./run-budget-guards.js";
import { newRunBudget, type RunBudgetSnapshot } from "./run-budget.js";
import { buildDefaultModelProfile } from "./orchestration-helpers.js";

registerU0aLifecycle();

async function createRunningOperation(
    kind: "plan" | "build",
    budget: RunBudgetSnapshot,
    workerId: string,
) {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", {
        prompt: `Budget guard ${nanoid(4)}`,
        mode: kind,
    });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data as {
        projectId: string;
        operationId: string;
    };
    const db = fx.dbClient.db;
    const initial = await loadOperationContext(db, projectId, operationId);
    expect(initial).not.toBeNull();
    await db
        .update(projectOperations)
        .set({
            status: "running",
            workerId,
            workerLeaseExpiresAt: new Date(Date.now() + 120_000),
            budgetSnapshot: budget,
        })
        .where(eq(projectOperations.id, initial!.operation.id));
    const ctx = { ...(await loadOperationContext(db, projectId, operationId))!, workerId };
    return { db, ctx };
}

it("rejects requests at the internal request safety limit with its own reason", async () => {
    const budget: RunBudgetSnapshot = {
        ...newRunBudget(fx.env, "plan"),
        max_cost: 100,
        request_limit: 1,
    };
    const { db, ctx } = await createRunningOperation("plan", budget, "req-safety-worker");
    const profile = buildDefaultModelProfile(fx.env);
    const endpoint = profile.endpoints[profile.routing.planning]!;
    const attempt = trackModelAttempt({ db, ctx, purpose: "planning" });
    await attempt(endpoint, { estimatedTokens: 10, outputReserve: 5 });
    await expect(
        attempt(endpoint, { estimatedTokens: 10, outputReserve: 5 }),
    ).rejects.toMatchObject({
        code: "BUDGET_EXCEEDED",
        details: { reason: "RUN_REQUEST_SAFETY_LIMIT", request_limit: 1, requests: 1 },
    });
    const rows = await db
        .select()
        .from(modelRequests)
        .where(eq(modelRequests.operationId, ctx.operation.id));
    expect(rows).toHaveLength(1);
});

it("blocks only unconfirmed work once cost, request or time budgets are exhausted", async () => {
    const budget: RunBudgetSnapshot = {
        ...newRunBudget(fx.env, "build"),
        max_cost: 1,
        request_limit: 50,
        duration_limit_ms: 3_600_000,
    };
    const { db, ctx } = await createRunningOperation("build", budget, "unconfirmed-guard-worker");
    const profile = buildDefaultModelProfile(fx.env);
    const endpoint = profile.endpoints[profile.routing.coding]!;
    const usage = normalizeModelUsage(
        { prompt_tokens: 10_000_000, completion_tokens: 100_000 },
        endpoint.pricingPerMillion,
    );
    const settle = await trackModelAttempt({ db, ctx, purpose: "coding" })(endpoint, {
        estimatedTokens: 1,
        outputReserve: 0,
    });
    expect(usage.cost_usd).toBeGreaterThan(budget.max_cost);
    await settle({
        endpointId: endpoint.id,
        modelName: endpoint.modelName,
        text: "done",
        reasoningText: "",
        toolCalls: [],
        finishReason: "stop",
        usage,
        attempts: 1,
    });

    await expect(ensureRunBudgetAllowsUnconfirmedWork(db, ctx, false)).rejects.toMatchObject({
        details: { reason: "RUN_COST_LIMIT" },
    });
    await expect(ensureRunBudgetAllowsUnconfirmedWork(db, ctx, true)).resolves.toBeUndefined();

    await db
        .update(projectOperations)
        .set({ budgetSnapshot: { ...budget, max_cost: 100, request_limit: 1 } })
        .where(eq(projectOperations.id, ctx.operation.id));
    await expect(ensureRunBudgetAllowsUnconfirmedWork(db, ctx, false)).rejects.toMatchObject({
        details: { reason: "RUN_REQUEST_SAFETY_LIMIT" },
    });

    await db
        .update(projectOperations)
        .set({ budgetSnapshot: { ...budget, max_cost: 100, elapsed_ms: budget.duration_limit_ms } })
        .where(eq(projectOperations.id, ctx.operation.id));
    await expect(ensureRunBudgetAllowsUnconfirmedWork(db, ctx, false)).rejects.toMatchObject({
        details: { reason: "RUN_DURATION_LIMIT" },
    });
});

const genericApp = [
    'import React from "react";',
    'type LoadState = "ready" | "reviewed";',
    "export function App() {",
    '    const [state, setState] = React.useState<LoadState>("ready");',
    "    return (",
    "        <main>",
    '            <button onClick={() => setState("reviewed")}>{state}</button>',
    '            <svg viewBox="0 0 10 10"><path d="M0 0h10v10H0z" /></svg>',
    "        </main>",
    "    );",
    "}",
].join("\n");

const brokenApp = 'import React from "react";\nexport function App() {\n    return <main>{\n';

const heavyUsage = { prompt_tokens: 20_000_000, completion_tokens: 2_000_000 };

function batchTools(
    calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
    usage: typeof heavyUsage | { prompt_tokens: number; completion_tokens: number },
) {
    return [
        ...calls.flatMap((call, index) => [
            {
                type: "tool_call_delta" as const,
                index,
                id: call.id,
                name: call.name,
                argumentsDelta: JSON.stringify(call.args),
            },
        ]),
        { type: "usage" as const, usage },
        { type: "done" as const, finishReason: "tool_calls" as const },
    ];
}

async function submitLiveLikeProject() {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", {
        mode: "build",
        prompt: "Build a small typed inventory dashboard.",
    });
    expect(submit.statusCode).toBe(201);
    return submit.json().data as { projectId: string; operationId: string };
}

function buildRunDeps(gateway: ModelGateway) {
    return {
        db: fx.dbClient.db,
        env: {
            ...fx.env,
            AB_MODEL_ENDPOINTS_JSON: "[]",
            AB_MODEL_ROUTING_JSON: "{}",
            AB_DEFAULT_RUN_MAX_COST_USD: 2,
            AB_DEFAULT_RUN_MAX_DURATION_SECONDS: 300,
            AB_SANDBOX_PROVIDER: "local-docker" as const,
            AB_SANDBOX_IMAGE: "app-builder/sandbox-base:v1",
        },
        logger: fx.app.log,
        sandboxProvider: new LocalDockerSandboxProvider(),
        modelGateway: gateway,
    };
}

it("R08: delivers an explicitly finished candidate without new model calls after cost is exhausted", async () => {
    const { projectId, operationId } = await submitLiveLikeProject();
    let codingCalls = 0;
    let sawNudge = false;
    const adapter = new MockModelProviderAdapter((_endpoint, request) => {
        if (request.purpose !== "coding") {
            return [
                { type: "text_delta", text: "Brief." },
                { type: "usage", usage: { prompt_tokens: 10, completion_tokens: 5 } },
                { type: "done", finishReason: "stop" },
            ];
        }
        codingCalls += 1;
        if (codingCalls === 1) {
            return [
                { type: "text_delta", text: "I will inspect the project first." },
                { type: "usage", usage: { prompt_tokens: 500, completion_tokens: 30 } },
                { type: "done", finishReason: "stop" },
            ];
        }
        const lastUser = [...request.messages].reverse().find((m) => m.role === "user");
        const text =
            lastUser?.content.map((part) => ("text" in part ? part.text : "")).join("") ?? "";
        if (text.includes("Continue the implementation")) sawNudge = true;
        return batchTools(
            [
                {
                    id: "w1",
                    name: "fs_write_file",
                    args: { path: "src/web/App.tsx", content: genericApp },
                },
                { id: "f1", name: "finish_build", args: { summary: "Typed inventory view" } },
            ],
            heavyUsage,
        );
    });
    const gateway = new ModelGateway(buildDefaultModelProfile(fx.env), adapter, { maxRetries: 0 });

    let snapshotAtHandover: Record<string, unknown> | undefined;
    await executeAgentOperation(
        {
            ...buildRunDeps(gateway),
            onHandoverCommit: async () => {
                const [row] = await fx.dbClient.db
                    .select({ budgetSnapshot: projectOperations.budgetSnapshot })
                    .from(projectOperations)
                    .where(eq(projectOperations.publicId, operationId));
                snapshotAtHandover = row?.budgetSnapshot as Record<string, unknown>;
            },
        },
        {
            projectPublicId: projectId,
            operationPublicId: operationId,
        },
    );

    const db = fx.dbClient.db;
    const [operation] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    const [project] = await db.select().from(projects).where(eq(projects.publicId, projectId));
    expect(operation?.status, operation?.errorCode ?? undefined).toBe("succeeded");
    expect(project?.currentVersionId).toBeTruthy();
    expect(sawNudge).toBe(true);
    expect(codingCalls).toBe(2);
    expect(snapshotAtHandover).toBeDefined();
    expect("active_since_ms" in snapshotAtHandover!).toBe(false);
}, 240_000);

it("preserves QA evidence and blocks unconfirmed delivery when budget runs out during repair", async () => {
    const { projectId, operationId } = await submitLiveLikeProject();
    let codingCalls = 0;
    const adapter = new MockModelProviderAdapter((_endpoint, request) => {
        if (request.purpose !== "coding") {
            return [
                { type: "text_delta", text: "Brief." },
                { type: "usage", usage: { prompt_tokens: 10, completion_tokens: 5 } },
                { type: "done", finishReason: "stop" },
            ];
        }
        codingCalls += 1;
        return batchTools(
            [
                {
                    id: "w1",
                    name: "fs_write_file",
                    args: { path: "src/web/App.tsx", content: brokenApp },
                },
                { id: "f1", name: "finish_build", args: { summary: "Attempted build" } },
            ],
            heavyUsage,
        );
    });
    const gateway = new ModelGateway(buildDefaultModelProfile(fx.env), adapter, { maxRetries: 0 });

    await executeAgentOperation(buildRunDeps(gateway), {
        projectPublicId: projectId,
        operationPublicId: operationId,
    });

    const db = fx.dbClient.db;
    const [operation] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    const [project] = await db.select().from(projects).where(eq(projects.publicId, projectId));
    expect(operation?.status, operation?.errorCode ?? undefined).toBe("failed");
    expect(operation?.errorCode).toBe("BUDGET_EXCEEDED");
    expect(project?.currentVersionId).toBeNull();
    expect(codingCalls).toBe(1);

    const notices = await db.select().from(messages).where(eq(messages.projectId, project!.id));
    const notice = notices.find((row) => row.type === "error_notice");
    const metadata = notice?.metadata as Record<string, unknown> | null;
    expect((metadata?.budgetDiagnostic as Record<string, unknown> | undefined)?.reason).toBe(
        "RUN_COST_LIMIT",
    );
    expect(String(metadata?.errorDetail ?? "")).toContain("First QA verification failure");

    const runs = await db
        .select()
        .from(verificationRuns)
        .where(eq(verificationRuns.projectId, project!.id));
    expect(runs.some((run) => run.verdict === "failed")).toBe(true);
}, 240_000);

it("reports RUN_DURATION_LIMIT even when sandbox tooling throws a non-AppError on abort", async () => {
    const { projectId, operationId } = await submitLiveLikeProject();
    let engineerDone = false;
    const adapter = new MockModelProviderAdapter((_endpoint, request) => {
        if (request.purpose !== "coding") {
            return [
                { type: "text_delta", text: "Brief." },
                { type: "usage", usage: { prompt_tokens: 10, completion_tokens: 5 } },
                { type: "done", finishReason: "stop" },
            ];
        }
        engineerDone = true;
        return batchTools([{ id: "f1", name: "finish_build", args: { summary: "Ready for QA" } }], {
            prompt_tokens: 100,
            completion_tokens: 10,
        });
    });
    const gateway = new ModelGateway(buildDefaultModelProfile(fx.env), adapter, { maxRetries: 0 });
    const baseProvider = new LocalDockerSandboxProvider();
    const originalExec = baseProvider.exec.bind(baseProvider);
    const hangingProvider = new Proxy(baseProvider, {
        get(target, prop, receiver) {
            if (prop === "exec") {
                return (
                    instanceId: string,
                    command: readonly string[],
                    options?: SandboxExecOptions,
                ) => {
                    if (engineerDone && options?.signal) {
                        return new Promise((_, reject) => {
                            options.signal!.addEventListener("abort", () => {
                                reject(new Error("plain SDK abort failure"));
                            });
                            void command;
                            void instanceId;
                        });
                    }
                    return originalExec(instanceId, command, options);
                };
            }
            return Reflect.get(target, prop, receiver);
        },
    });
    const deps = {
        ...buildRunDeps(gateway),
        env: {
            ...fx.env,
            AB_MODEL_ENDPOINTS_JSON: "[]",
            AB_MODEL_ROUTING_JSON: "{}",
            AB_DEFAULT_RUN_MAX_COST_USD: 5,
            AB_DEFAULT_RUN_MAX_DURATION_SECONDS: 2,
            AB_SANDBOX_PROVIDER: "local-docker" as const,
            AB_SANDBOX_IMAGE: "app-builder/sandbox-base:v1",
        },
        sandboxProvider: hangingProvider,
    };
    await executeAgentOperation(deps, {
        projectPublicId: projectId,
        operationPublicId: operationId,
    });

    const db = fx.dbClient.db;
    const [operation] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    expect(operation?.status).toBe("failed");
    expect(operation?.errorCode).toBe("BUDGET_EXCEEDED");
    const notices = await db
        .select()
        .from(messages)
        .where(eq(messages.projectId, operation!.projectId));
    const notice = notices.find((row) => row.type === "error_notice");
    const metadata = notice?.metadata as Record<string, unknown> | null;
    expect((metadata?.budgetDiagnostic as Record<string, unknown> | undefined)?.reason).toBe(
        "RUN_DURATION_LIMIT",
    );
    const runs = await db
        .select()
        .from(verificationRuns)
        .where(eq(verificationRuns.projectId, operation!.projectId));
    expect(runs).toHaveLength(1);
    expect((runs[0]?.summary as Record<string, unknown>)?.errorCode).toBe("BUDGET_EXCEEDED");
    const items = await db
        .select()
        .from(verificationResults)
        .where(eq(verificationResults.verificationRunId, runs[0]!.id));
    if (runs[0]?.verdict === "inconclusive") {
        expect(runs[0]?.executionStatus).toBe("timed_out");
        expect((runs[0]?.summary as Record<string, unknown>)?.budgetReason).toBe(
            "RUN_DURATION_LIMIT",
        );
        expect(items.every((row) => row.outcome === "not_executed")).toBe(true);
    } else {
        expect(runs[0]?.verdict).toBe("failed");
        expect(items.some((row) => row.outcome === "failed")).toBe(true);
        expect(String(metadata?.errorDetail ?? "")).toContain("First QA verification failure");
    }
}, 120_000);
it("records one inconclusive verification fallback when context-limit budget code aborts before QA", async () => {
    const { projectId, operationId } = await submitLiveLikeProject();
    let codingCalls = 0;
    const adapter = {
        async *streamChat(_ep: never, request: { purpose: string }) {
            if (request.purpose !== "coding") {
                yield { type: "text_delta" as const, text: "brief" };
                yield { type: "done" as const, finishReason: "stop" as const };
                return;
            }
            codingCalls += 1;
            throw new AppError({
                code: "BUDGET_EXCEEDED",
                statusCode: 422,
                message: "Model input exceeds the effective context budget.",
                details: { reason: "MODEL_CONTEXT_LIMIT" },
            });
        },
    };
    const gateway = new ModelGateway(buildDefaultModelProfile(fx.env), adapter, { maxRetries: 0 });
    await executeAgentOperation(
        {
            db: fx.dbClient.db,
            env: {
                ...fx.env,
                AB_MODEL_ENDPOINTS_JSON: "[]",
                AB_MODEL_ROUTING_JSON: "{}",
                AB_DEFAULT_RUN_MAX_COST_USD: 5,
                AB_DEFAULT_RUN_MAX_DURATION_SECONDS: 60,
                AB_SANDBOX_PROVIDER: "local-docker" as const,
                AB_SANDBOX_IMAGE: "app-builder/sandbox-base:v1",
            },
            logger: fx.app.log,
            sandboxProvider: new LocalDockerSandboxProvider(),
            modelGateway: gateway,
        },
        { projectPublicId: projectId, operationPublicId: operationId },
    );
    const db = fx.dbClient.db;
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    expect(op?.status).toBe("failed");
    expect(op?.errorCode).toBe("BUDGET_EXCEEDED");
    expect(codingCalls).toBe(1);
    const runs = await db
        .select()
        .from(verificationRuns)
        .where(eq(verificationRuns.operationId, op!.id));
    expect(runs).toHaveLength(1);
    expect(runs[0]?.verdict).toBe("inconclusive");
    expect(runs[0]?.executionStatus).toBe("errored");
}, 120_000);
