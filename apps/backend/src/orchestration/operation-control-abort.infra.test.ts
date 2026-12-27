import { nanoid } from "nanoid";
import { and, eq, inArray } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import type { Logger } from "pino";
import {
    ModelGateway,
    type ModelCompletionRequest,
    type ModelStreamChunk,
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
    agentExecutions,
    agentTasks,
    agentToolCalls,
    projectOperations,
    projectRepositories,
    projectVersions,
    projects,
    verificationRuns,
} from "../infrastructure/db/schema/index.js";
import {
    LocalDockerSandboxProvider,
    type SandboxProvider,
} from "../infrastructure/sandbox/sandbox-provider.js";
import { createOutboxDispatcher } from "../infrastructure/queue/outbox-dispatcher.js";
import { startOperationControlListener } from "./operation-control-listener.js";
import { executeAgentOperation } from "./operation-runner.js";
import {
    intentBuildProceedText,
    mockVerificationScriptJson,
} from "../testing/intent-model-stub.js";
import { readFileContent } from "../infrastructure/git/bare-repo-manager.js";
import { resolveRepoDir } from "../infrastructure/git/repo-paths.js";
import { buildDefaultModelProfile } from "./orchestration-helpers.js";

registerU0aLifecycle();

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => (resolve = r));
    return { promise, resolve };
}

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

async function submitBuildProject(prompt: string) {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const res = await post("/api/v1/projects/submit", { mode: "build", prompt });
    expect(res.statusCode).toBe(201);
    return res.json().data as { projectId: string; operationId: string };
}

function runDeps(gateway: ModelGateway, sandboxProvider?: SandboxProvider) {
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
        `control-test-${nanoid(6)}`,
        fx.app.log,
    );
    try {
        await dispatcher.dispatchBatch(500);
    } finally {
        await dispatcher.close();
    }
}

async function readOp(operationId: string) {
    const [row] = await fx.dbClient.db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    return row!;
}

it("pauses an active model stream via Redis control pubsub, stops clock at request, and resumes without burning task retries", async () => {
    const { projectId, operationId } = await submitBuildProject("Pause stream test inventory app");
    const modelStarted = deferred();
    let streamAbortedAt = 0;
    let codingTurns = 0;
    const adapter = {
        async *streamChat(
            _ep: never,
            request: { purpose: string; messages: ModelCompletionRequest["messages"] },
            signal?: AbortSignal,
        ): AsyncIterable<ModelStreamChunk> {
            if (request.purpose === "impactAnalysis") {
                yield { type: "text_delta", text: intentBuildProceedText(request) };
                yield { type: "done", finishReason: "stop" };
                return;
            }
            if (request.purpose !== "coding") {
                yield { type: "text_delta", text: "brief" };
                yield { type: "done", finishReason: "stop" };
                return;
            }
            codingTurns += 1;
            if (codingTurns === 1) {
                modelStarted.resolve();
                yield { type: "text_delta", text: "partial" };
                await new Promise((_, reject) => {
                    signal?.addEventListener("abort", () => {
                        streamAbortedAt = Date.now();
                        reject(new Error("stream aborted"));
                    });
                });
                return;
            }
            yield {
                type: "tool_call_delta",
                index: 0,
                id: "finish-1",
                name: "finish_build",
                argumentsDelta: JSON.stringify({ summary: "Resumed build done" }),
            };
            yield { type: "usage", usage: { prompt_tokens: 100, completion_tokens: 20 } };
            yield { type: "done", finishReason: "tool_calls" };
        },
    };
    const gateway = new ModelGateway(buildDefaultModelProfile(fx.env), adapter, { maxRetries: 0 });
    const stopListener = await startOperationControlListener(
        fx.env.REDIS_URL,
        fx.app.log as Logger,
    );
    try {
        const run1 = executeAgentOperation(runDeps(gateway), {
            projectPublicId: projectId,
            operationPublicId: operationId,
        });
        await withTimeout(modelStarted.promise, 60_000);

        const pauseRes = await post(
            `/api/v1/projects/${projectId}/operations/${operationId}/interrupt`,
            {},
        );
        expect(pauseRes.statusCode).toBe(200);
        const atPause = await readOp(operationId);
        const snapAtPause = atPause.budgetSnapshot as Record<string, number>;
        expect(atPause.status).toBe("pausing");
        expect("active_since_ms" in snapAtPause).toBe(false);

        await flushControlOutbox();
        await withTimeout(run1, 20_000);
        expect(streamAbortedAt).toBeGreaterThan(0);

        const afterPause = await readOp(operationId);
        const snapAfterPause = afterPause.budgetSnapshot as Record<string, number>;
        expect(afterPause.status).toBe("paused");
        expect(afterPause.errorCode).toBeNull();
        expect(snapAfterPause.elapsed_ms).toBe(snapAtPause.elapsed_ms);

        const db = fx.dbClient.db;
        const runs = await db
            .select()
            .from(verificationRuns)
            .where(eq(verificationRuns.operationId, afterPause.id));
        expect(runs).toHaveLength(0);
        const tasksAfterPause = await db
            .select()
            .from(agentTasks)
            .where(eq(agentTasks.projectId, afterPause.projectId));
        expect(tasksAfterPause.some((t) => t.status === "cancelled")).toBe(true);
        expect(tasksAfterPause.every((t) => t.status !== "failed")).toBe(true);

        const resumeRes = await post(
            `/api/v1/projects/${projectId}/operations/${operationId}/resume`,
            {},
        );
        expect(resumeRes.statusCode).toBe(200);
        await withTimeout(
            executeAgentOperation(runDeps(gateway), {
                projectPublicId: projectId,
                operationPublicId: operationId,
            }),
            120_000,
        );
        const resumed = await readOp(operationId);
        expect(resumed.status, resumed.errorCode ?? undefined).toBe("succeeded");
        const tasksAfterResume = await db
            .select()
            .from(agentTasks)
            .where(eq(agentTasks.projectId, resumed.projectId));
        const activeTasks = tasksAfterResume.filter(
            (t) => t.status !== "cancelled" && t.kind === "implement",
        );
        expect(activeTasks.length).toBeGreaterThanOrEqual(1);
        expect(activeTasks.every((t) => t.attemptCount === 1)).toBe(true);
    } finally {
        await stopListener();
    }
}, 180_000);

it("stops budget clock at request commit even when the Pub/Sub message is never delivered", async () => {
    const { projectId, operationId } = await submitBuildProject("Missed pubsub fallback test");
    const streamStarted = deferred();
    const releaseStream = deferred();
    let turns = 0;
    const adapter = {
        async *streamChat(
            _ep: never,
            request: { purpose: string; messages: ModelCompletionRequest["messages"] },
        ): AsyncIterable<ModelStreamChunk> {
            if (request.purpose === "impactAnalysis") {
                yield { type: "text_delta", text: intentBuildProceedText(request) };
                yield { type: "done", finishReason: "stop" };
                return;
            }
            if (request.purpose !== "coding") {
                yield { type: "text_delta", text: "brief" };
                yield { type: "done", finishReason: "stop" };
                return;
            }
            turns += 1;
            if (turns === 1) {
                streamStarted.resolve();
                await releaseStream.promise;
                yield { type: "text_delta", text: "plain partial text" };
                yield { type: "usage", usage: { prompt_tokens: 50, completion_tokens: 10 } };
                yield { type: "done", finishReason: "stop" };
            }
        },
    };
    const gateway = new ModelGateway(buildDefaultModelProfile(fx.env), adapter, { maxRetries: 0 });
    const run = executeAgentOperation(runDeps(gateway), {
        projectPublicId: projectId,
        operationPublicId: operationId,
    });
    await withTimeout(streamStarted.promise, 60_000);
    const pauseRes = await post(
        `/api/v1/projects/${projectId}/operations/${operationId}/interrupt`,
        {},
    );
    expect(pauseRes.statusCode).toBe(200);
    const atPause = await readOp(operationId);
    const snapAtPause = atPause.budgetSnapshot as Record<string, number>;
    expect("active_since_ms" in snapAtPause).toBe(false);
    // Deliberately do not flush outbox or run listener: no Pub/Sub message reaches the Worker.
    releaseStream.resolve();
    await withTimeout(run, 60_000);

    const after = await readOp(operationId);
    const snapAfter = after.budgetSnapshot as Record<string, number>;
    expect(after.status).toBe("paused");
    expect(snapAfter.elapsed_ms).toBe(snapAtPause.elapsed_ms);
}, 120_000);

function writeThenFinishAdapter(changedApp: string) {
    let codingTurns = 0;
    return {
        async *streamChat(
            _ep: never,
            request: { purpose: string; messages: ModelCompletionRequest["messages"] },
        ): AsyncIterable<ModelStreamChunk> {
            if (request.purpose === "impactAnalysis") {
                yield { type: "text_delta", text: intentBuildProceedText(request) };
                yield { type: "done", finishReason: "stop" };
                return;
            }
            if (request.purpose !== "coding") {
                yield { type: "text_delta", text: "brief" };
                yield { type: "done", finishReason: "stop" };
                return;
            }
            codingTurns += 1;
            const call =
                codingTurns === 1
                    ? {
                          id: "w-pause",
                          name: "fs_write_file",
                          args: { path: "src/web/App.tsx", content: changedApp },
                      }
                    : {
                          id: "finish-resume",
                          name: "finish_build",
                          args: { summary: "Built checkpointed workspace" },
                      };
            yield {
                type: "tool_call_delta",
                index: 0,
                id: call.id,
                name: call.name,
                argumentsDelta: JSON.stringify(call.args),
            };
            yield { type: "usage", usage: { prompt_tokens: 100, completion_tokens: 20 } };
            yield { type: "done", finishReason: "tool_calls" };
        },
    };
}

it("aborts an in-flight write on cancel, closes unknown tools, and never marks failed", async () => {
    const { projectId, operationId } = await submitBuildProject("Cancel slow write test");
    const writeEntered = deferred();
    const releaseWrite = deferred();
    const base = new LocalDockerSandboxProvider();
    const proxyProvider = new Proxy(base, {
        get(target, prop, receiver) {
            if (prop === "writeFiles") {
                return async (instanceId: string, files: { path: string; content: string }[]) => {
                    writeEntered.resolve();
                    await releaseWrite.promise;
                    return base.writeFiles!(instanceId, files);
                };
            }
            return Reflect.get(target, prop, receiver);
        },
    });
    const gateway = new ModelGateway(
        buildDefaultModelProfile(fx.env),
        writeThenFinishAdapter("export function App() { return <main>cancel</main>; }"),
        { maxRetries: 0 },
    );
    const stopListener = await startOperationControlListener(
        fx.env.REDIS_URL,
        fx.app.log as Logger,
    );
    try {
        const run = executeAgentOperation(runDeps(gateway, proxyProvider), {
            projectPublicId: projectId,
            operationPublicId: operationId,
        });
        await withTimeout(writeEntered.promise, 60_000);
        const stopRes = await post(
            `/api/v1/projects/${projectId}/operations/${operationId}/stop`,
            {},
        );
        expect(stopRes.statusCode).toBe(200);
        await flushControlOutbox();
        releaseWrite.resolve();
        await withTimeout(run, 30_000);

        const after = await readOp(operationId);
        expect(after.status).toBe("cancelled");
        expect(after.errorCode).toBeNull();
        const db = fx.dbClient.db;
        const leftoverTools = await db
            .select()
            .from(agentToolCalls)
            .where(
                and(
                    eq(agentToolCalls.operationId, after.id),
                    inArray(agentToolCalls.status, ["running", "unknown"]),
                ),
            );
        expect(leftoverTools).toHaveLength(0);
        const failedExecs = await db
            .select()
            .from(agentExecutions)
            .where(
                and(
                    eq(agentExecutions.projectId, after.projectId),
                    eq(agentExecutions.status, "failed"),
                ),
            );
        expect(failedExecs).toHaveLength(0);
        const failedTasks = await db
            .select()
            .from(agentTasks)
            .where(and(eq(agentTasks.projectId, after.projectId), eq(agentTasks.status, "failed")));
        expect(failedTasks).toHaveLength(0);
    } finally {
        releaseWrite.resolve();
        await stopListener();
    }
}, 120_000);

it("closes unknown write outcome before checkpoint, pauses resumably, and resumes from written files", async () => {
    const { projectId, operationId } = await submitBuildProject("Pause after write outcome lost");
    const changedApp = "export function App() { return <main>written-before-pause</main>; }\n";
    const writeDone = deferred();
    const base = new LocalDockerSandboxProvider();
    const proxyProvider = new Proxy(base, {
        get(target, prop, receiver) {
            if (prop === "writeFiles") {
                return async (instanceId: string, files: { path: string; content: string }[]) => {
                    const result = await base.writeFiles!(instanceId, files);
                    writeDone.resolve();
                    await new Promise((r) => setTimeout(r, 1_000));
                    return result;
                };
            }
            return Reflect.get(target, prop, receiver);
        },
    });
    const gateway = new ModelGateway(
        buildDefaultModelProfile(fx.env),
        writeThenFinishAdapter(changedApp),
        {
            maxRetries: 0,
        },
    );
    const stopListener = await startOperationControlListener(
        fx.env.REDIS_URL,
        fx.app.log as Logger,
    );
    try {
        const run1 = executeAgentOperation(runDeps(gateway, proxyProvider), {
            projectPublicId: projectId,
            operationPublicId: operationId,
        });
        await withTimeout(writeDone.promise, 60_000);
        const pauseRes = await post(
            `/api/v1/projects/${projectId}/operations/${operationId}/interrupt`,
            {},
        );
        expect(pauseRes.statusCode).toBe(200);
        await flushControlOutbox();
        await withTimeout(run1, 30_000);

        const db = fx.dbClient.db;
        const afterPause = await readOp(operationId);
        expect(afterPause.status).toBe("paused");
        const unknownOrRunning = await db
            .select()
            .from(agentToolCalls)
            .where(
                and(
                    eq(agentToolCalls.operationId, afterPause.id),
                    inArray(agentToolCalls.status, ["running", "unknown"]),
                ),
            );
        expect(unknownOrRunning).toHaveLength(0);

        const resumeRes = await post(
            `/api/v1/projects/${projectId}/operations/${operationId}/resume`,
            {},
        );
        expect(resumeRes.statusCode).toBe(200);
        await withTimeout(
            executeAgentOperation(runDeps(gateway, new LocalDockerSandboxProvider()), {
                projectPublicId: projectId,
                operationPublicId: operationId,
            }),
            120_000,
        );
        const finalOp = await readOp(operationId);
        expect(finalOp.status, finalOp.errorCode ?? undefined).toBe("succeeded");

        const [project] = await db
            .select()
            .from(projects)
            .where(eq(projects.id, finalOp.projectId));
        const [repo] = await db
            .select()
            .from(projectRepositories)
            .where(eq(projectRepositories.projectId, project!.id));
        const [version] = await db
            .select()
            .from(projectVersions)
            .where(eq(projectVersions.id, project!.currentVersionId!));
        const repoDir = resolveRepoDir(fx.env.AB_DATA_ROOT, repo!.repositoryKey);
        const content = await readFileContent(repoDir, version!.commitOid, "src/web/App.tsx");
        expect(content).toContain("written-before-pause");
    } finally {
        await stopListener();
    }
}, 180_000);
