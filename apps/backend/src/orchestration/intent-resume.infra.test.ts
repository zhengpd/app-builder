import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import type { Logger } from "pino";
import { ModelGateway, type ModelStreamChunk } from "../agents/model-gateway.js";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    post,
    registerU0aLifecycle,
    state,
} from "../api/u0a-infra-fixtures.js";
import { projectOperations, projectVersions, projects } from "../infrastructure/db/schema/index.js";
import { LocalDockerSandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { createOutboxDispatcher } from "../infrastructure/queue/outbox-dispatcher.js";
import { startOperationControlListener } from "./operation-control-listener.js";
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

async function flushControlOutbox() {
    const dispatcher = createOutboxDispatcher(
        fx.dbClient.db,
        fx.env.REDIS_URL,
        `intent-resume-${nanoid(6)}`,
        fx.app.log,
    );
    try {
        await dispatcher.dispatchBatch(500);
    } finally {
        await dispatcher.close();
    }
}

function runDeps(gateway: ModelGateway) {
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
        sandboxProvider: new LocalDockerSandboxProvider(),
        modelGateway: gateway,
    };
}

function streamText(text: string, finishReason: "stop" | "tool_calls" = "stop") {
    return [
        { type: "text_delta", text },
        { type: "usage", usage: { prompt_tokens: 100, completion_tokens: 20 } },
        { type: "done", finishReason },
    ] as const;
}

it("INT-P12: keeps the started route and avoids re-recognition or duplicate delivery after pause and resume", async () => {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const prompt = "Tune the workspace board so managers can track overdue cards smoothly";
    const submit = await post("/api/v1/projects/submit", { mode: "build", prompt });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data as {
        projectId: string;
        operationId: string;
    };

    let modelStartedResolve!: () => void;
    const modelStarted = new Promise<void>((resolve) => (modelStartedResolve = resolve));
    let intentCalls = 0;
    let codingTurns = 0;
    const gateway = new ModelGateway(
        buildDefaultModelProfile(fx.env),
        {
            async *streamChat(
                _endpoint: unknown,
                request: { purpose: string },
                signal?: AbortSignal,
            ): AsyncIterable<ModelStreamChunk> {
                if (request.purpose === "impactAnalysis") {
                    intentCalls += 1;
                    const candidate =
                        intentCalls === 1
                            ? {
                                  goal: prompt,
                                  actions: [
                                      {
                                          kind: "create",
                                          description: prompt,
                                          targetIds: [],
                                          source: "explicit",
                                          quote: prompt,
                                      },
                                  ],
                                  targets: [],
                                  constraints: [],
                                  ambiguities: [],
                                  conflicts: [],
                              }
                            : {
                                  goal: prompt,
                                  actions: [
                                      {
                                          kind: "explain",
                                          description: prompt,
                                          targetIds: [],
                                          source: "explicit",
                                          quote: prompt,
                                      },
                                  ],
                                  targets: [],
                                  constraints: [],
                                  ambiguities: [],
                                  conflicts: [],
                              };
                    yield* streamText(JSON.stringify(candidate));
                    return;
                }
                if (request.purpose !== "coding") {
                    yield* streamText("brief");
                    return;
                }
                codingTurns += 1;
                if (codingTurns === 1) {
                    modelStartedResolve();
                    yield { type: "text_delta", text: "partial work" };
                    await new Promise((_, reject) => {
                        signal?.addEventListener("abort", () => reject(new Error("aborted")));
                    });
                    return;
                }
                yield {
                    type: "tool_call_delta",
                    index: 0,
                    id: "finish-intent-resume",
                    name: "finish_build",
                    argumentsDelta: JSON.stringify({ summary: "Resumed intent build" }),
                };
                yield { type: "usage", usage: { prompt_tokens: 100, completion_tokens: 20 } };
                yield { type: "done", finishReason: "tool_calls" };
            },
        } as never,
        { maxRetries: 0 },
    );

    const stopListener = await startOperationControlListener(
        fx.env.REDIS_URL,
        fx.app.log as Logger,
    );
    const target = { projectPublicId: projectId, operationPublicId: operationId };
    try {
        const firstRun = executeAgentOperation(runDeps(gateway), target);
        await withTimeout(modelStarted, 60_000);
        expect(
            (await post(`/api/v1/projects/${projectId}/operations/${operationId}/interrupt`, {}))
                .statusCode,
        ).toBe(200);
        await flushControlOutbox();
        await withTimeout(firstRun, 20_000);

        expect(
            (await post(`/api/v1/projects/${projectId}/operations/${operationId}/resume`, {}))
                .statusCode,
        ).toBe(200);
        await withTimeout(executeAgentOperation(runDeps(gateway), target), 120_000);
    } finally {
        await stopListener();
    }

    const db = fx.dbClient.db;
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    const [project] = await db.select().from(projects).where(eq(projects.publicId, projectId));
    expect(op?.status, op?.errorCode ?? undefined).toBe("succeeded");
    expect(project?.currentVersionId).not.toBeNull();
    const versions = await db
        .select()
        .from(projectVersions)
        .where(eq(projectVersions.projectId, project!.id));
    expect(versions).toHaveLength(1);
    expect(intentCalls).toBe(1);
}, 180_000);
