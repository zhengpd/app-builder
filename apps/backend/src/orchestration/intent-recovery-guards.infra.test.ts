import { nanoid } from "nanoid";
import { and, eq, ne } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { ModelGateway, type ModelStreamChunk } from "../agents/model-gateway.js";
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
    messages,
    operationInstructions,
    operationInteractions,
    projectOperations,
    projectRequirements,
    projectVersions,
    projects,
} from "../infrastructure/db/schema/index.js";
import { LocalDockerSandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { createOutboxDispatcher } from "../infrastructure/queue/outbox-dispatcher.js";
import { startOperationControlListener } from "./operation-control-listener.js";
import { checkOperationControlState, loadOperationContext } from "./operation-loop.js";
import { executeAgentOperation } from "./operation-runner.js";
import { buildDefaultModelProfile } from "./orchestration-helpers.js";

registerU0aLifecycle();

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

async function submitBuild(prompt: string) {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const res = await post("/api/v1/projects/submit", { mode: "build", prompt });
    expect(res.statusCode).toBe(201);
    return res.json().data as { projectId: string; operationId: string };
}

function runDeps(gateway: ModelGateway, sandboxProvider?: LocalDockerSandboxProvider) {
    return {
        db: fx.dbClient.db,
        env: {
            ...fx.env,
            AB_MODEL_ENDPOINTS_JSON: "[]",
            AB_MODEL_ROUTING_JSON: "{}",
            AB_DEFAULT_RUN_MAX_COST_USD: 10,
            AB_DEFAULT_RUN_MAX_DURATION_SECONDS: 300,
            AB_SANDBOX_PROVIDER: "local-docker" as const,
            AB_SANDBOX_IMAGE: "app-builder/sandbox-base:v1",
        },
        logger: fx.app.log,
        sandboxProvider: sandboxProvider ?? new LocalDockerSandboxProvider(),
        modelGateway: gateway,
    };
}

async function flushControlOutbox() {
    const dispatcher = createOutboxDispatcher(
        fx.dbClient.db,
        fx.env.REDIS_URL,
        `intent-guard-${nanoid(6)}`,
        fx.app.log,
    );
    try {
        await dispatcher.dispatchBatch(500);
    } finally {
        await dispatcher.close();
    }
}

function candidateJson(kind: "create" | "modify", quote: string, ambiguities: string[] = []) {
    return JSON.stringify({
        goal: quote,
        actions: [{ kind, description: quote, targetIds: [], source: "explicit", quote }],
        targets: [],
        constraints: [],
        ambiguities: ambiguities.map((description) => ({
            description,
            targetIds: [],
            impact: description,
        })),
        conflicts: [],
    });
}

function emitText(text: string) {
    return [
        { type: "text_delta", text },
        { type: "usage", usage: { prompt_tokens: 80, completion_tokens: 20 } },
        { type: "done", finishReason: "stop" },
    ] as const;
}

it("re-recognizes intent with the clarification answer instead of trusting placeholder tasks", async () => {
    const prompt = "Adjust the board workflow so owners can track tasks better";
    const { projectId, operationId } = await submitBuild(prompt);
    let intentCalls = 0;
    let secondIntentPayload = "";
    const gateway = new ModelGateway(
        buildDefaultModelProfile(fx.env),
        {
            async *streamChat(
                _endpoint: unknown,
                request: { purpose: string; messages: unknown },
            ): AsyncIterable<ModelStreamChunk> {
                if (request.purpose === "impactAnalysis") {
                    intentCalls += 1;
                    if (intentCalls === 1) {
                        yield* emitText(
                            candidateJson("modify", "Adjust the board workflow", [
                                "Which cards should owners see?",
                            ]),
                        );
                    } else {
                        secondIntentPayload = JSON.stringify(request.messages);
                        yield* emitText(candidateJson("create", "Adjust the board workflow"));
                    }
                    return;
                }
                if (request.purpose !== "coding") {
                    yield* emitText("brief");
                    return;
                }
                yield {
                    type: "tool_call_delta",
                    index: 0,
                    id: "finish-after-clarify",
                    name: "finish_build",
                    argumentsDelta: JSON.stringify({ summary: "Built after clarification" }),
                };
                yield { type: "usage", usage: { prompt_tokens: 100, completion_tokens: 20 } };
                yield { type: "done", finishReason: "tool_calls" };
            },
        } as never,
        { maxRetries: 0 },
    );

    const target = { projectPublicId: projectId, operationPublicId: operationId };
    await executeAgentOperation(runDeps(gateway), target);
    const db = fx.dbClient.db;
    const [waiting] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    expect(waiting?.status).toBe("waiting_for_user");
    const [interaction] = await db
        .select()
        .from(operationInteractions)
        .where(eq(operationInteractions.operationId, waiting!.id));
    const answer = "Managers only see overdue cards, please update them";
    const respond = await post(
        `/api/v1/projects/${projectId}/operations/${operationId}/interactions/${interaction!.publicId}/respond`,
        { decision: "answer", payload: { answer } },
    );
    expect(respond.statusCode).toBe(200);

    await withTimeout(executeAgentOperation(runDeps(gateway), target), 120_000);
    const [done] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    expect(done?.status, done?.errorCode ?? undefined).toBe("succeeded");
    expect(intentCalls).toBe(2);
    expect(secondIntentPayload).toContain("Managers only see overdue cards");
    const versions = await db
        .select()
        .from(projectVersions)
        .where(eq(projectVersions.operationId, done!.id));
    expect(versions).toHaveLength(1);
}, 180_000);

it("resumes a paused explain_only Build as read-only with zero sandbox, version, candidate or duplicate answer", async () => {
    const { projectId, operationId } = await submitBuild("数据如何保存？");
    let codingCalls = 0;
    let notifyStarted!: () => void;
    const modelStarted = new Promise<void>((resolve) => (notifyStarted = resolve));
    const gateway = new ModelGateway(
        buildDefaultModelProfile(fx.env),
        {
            async *streamChat(
                _endpoint: unknown,
                request: { purpose: string },
                signal?: AbortSignal,
            ): AsyncIterable<ModelStreamChunk> {
                if (request.purpose !== "coding") {
                    yield* emitText("brief");
                    return;
                }
                codingCalls += 1;
                if (codingCalls === 1) {
                    notifyStarted();
                    yield { type: "text_delta", text: "partial answer" };
                    await new Promise((_, reject) => {
                        signal?.addEventListener("abort", () => reject(new Error("aborted")));
                    });
                    return;
                }
                yield* emitText("任务数据会保存在应用自己的存储中。");
            },
        } as never,
        { maxRetries: 0 },
    );
    const provider = new LocalDockerSandboxProvider();
    let provisions = 0;
    const originalProvision = provider.provision.bind(provider);
    provider.provision = (spec) => {
        provisions += 1;
        return originalProvision(spec);
    };
    const stopListener = await startOperationControlListener(fx.env.REDIS_URL, fx.app.log as never);
    const target = { projectPublicId: projectId, operationPublicId: operationId };
    try {
        const firstRun = executeAgentOperation(runDeps(gateway, provider), target);
        await withTimeout(modelStarted, 30_000);
        expect(
            (await post(`/api/v1/projects/${projectId}/operations/${operationId}/interrupt`, {}))
                .statusCode,
        ).toBe(200);
        await flushControlOutbox();
        await withTimeout(firstRun, 30_000);
        expect(
            (await post(`/api/v1/projects/${projectId}/operations/${operationId}/resume`, {}))
                .statusCode,
        ).toBe(200);
        await withTimeout(executeAgentOperation(runDeps(gateway, provider), target), 60_000);
    } finally {
        await stopListener();
    }

    const db = fx.dbClient.db;
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    expect(op?.status, op?.errorCode ?? undefined).toBe("succeeded");
    expect(provisions).toBe(0);
    expect(
        await db.select().from(projectVersions).where(eq(projectVersions.operationId, op!.id)),
    ).toHaveLength(0);
    expect(
        await db.select().from(artifacts).where(eq(artifacts.sourceOperationId, op!.id)),
    ).toHaveLength(0);
    expect(
        await db
            .select()
            .from(deliveryCandidates)
            .where(eq(deliveryCandidates.operationId, op!.id)),
    ).toHaveLength(0);
    const answers = await db
        .select()
        .from(messages)
        .where(and(eq(messages.operationId, op!.id), eq(messages.role, "assistant")));
    expect(
        answers.filter((row) => row.content.includes("任务数据会保存在应用自己的存储中")),
    ).toHaveLength(1);
}, 120_000);

async function setupRunningOpWithRequirement(prompt: string) {
    const { projectId, operationId } = await submitBuild(prompt);
    const workerId = `w-${nanoid(8)}`;
    const db = fx.dbClient.db;
    await db
        .update(projectOperations)
        .set({
            status: "running",
            workerId,
            workerLeaseExpiresAt: new Date(Date.now() + 120_000),
        })
        .where(eq(projectOperations.publicId, operationId));
    const loaded = (await loadOperationContext(db, projectId, operationId))!;
    const ctx = { ...loaded, workerId };
    await db.insert(projectRequirements).values({
        publicId: nanoid(21),
        projectId: ctx.project.id,
        logicalKey: `req-${nanoid(6)}`,
        revision: 1,
        title: "Existing requirement",
        description: "Existing active behavior must be preserved",
        sourceType: "user",
        status: "active",
    });
    return { projectId, operationId, opId: ctx.operation.id, ctx };
}

it("merges a literal in-scope steer even when active requirements exist and rejects clientSubmitId content drift", async () => {
    const prompt = "把提交按钮改成红色";
    const env = await setupRunningOpWithRequirement(prompt);
    const url = `/api/v1/projects/${env.projectId}/operations/${env.operationId}/instructions`;
    const clientSubmitId = nanoid();
    const first = await post(url, {
        content: prompt,
        clientSubmitId,
        deliveryMode: "steer",
    });
    expect(first.statusCode).toBe(201);

    const drift = await post(url, {
        content: "改成蓝色",
        clientSubmitId,
        deliveryMode: "steer",
    });
    expect(drift.statusCode).toBe(409);

    const replay = await post(url, {
        content: prompt,
        clientSubmitId,
        deliveryMode: "steer",
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json().data.id).toBe(first.json().data.id);

    const control = await checkOperationControlState(fx.dbClient.db, env.ctx);
    expect(control.stopped).toBe(false);
    expect(control.steerMessages).toContain(prompt);
    const rows = await fx.dbClient.db
        .select()
        .from(operationInstructions)
        .where(
            and(
                eq(operationInstructions.operationId, env.opId),
                ne(operationInstructions.status, "cancelled"),
            ),
        );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("merged");
}, 60_000);
