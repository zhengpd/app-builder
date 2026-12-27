import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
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
    messages,
    operationInstructions,
    projectOperations,
    projectVersions,
    projects,
} from "../infrastructure/db/schema/index.js";
import { LocalDockerSandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { loadOperationContext } from "./operation-loop.js";
import { executeAgentOperation } from "./operation-runner.js";
import { prepareRuntimeIntent } from "./intent/runtime.js";
import { verifyIntentScope } from "./intent/verification.js";
import type { RuntimeIntent } from "./intent/runtime.js";
import type { ModelRequestCeilings } from "./model-attempt-ledger.js";
import { buildDefaultModelProfile } from "./orchestration-helpers.js";

registerU0aLifecycle();

async function submitBuild(prompt: string) {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const res = await post("/api/v1/projects/submit", { mode: "build", prompt });
    expect(res.statusCode).toBe(201);
    return res.json().data as { projectId: string; operationId: string };
}

function emitText(text: string) {
    return [
        { type: "text_delta", text },
        { type: "usage", usage: { prompt_tokens: 60, completion_tokens: 20 } },
        { type: "done", finishReason: "stop" },
    ] as const;
}

it("M01: merged Steer text enters effective recognition message and passes explicit quote verification into IR", async () => {
    const { projectId, operationId } = await submitBuild("优化任务看板的布局样式");
    const db = fx.dbClient.db;
    await db
        .update(projectOperations)
        .set({
            status: "running",
            workerId: "w-m01",
            workerLeaseExpiresAt: new Date(Date.now() + 120_000),
        })
        .where(eq(projectOperations.publicId, operationId));
    const url = `/api/v1/projects/${projectId}/operations/${operationId}/instructions`;
    const steerText = "调整任务看板的字体样式";
    const appended = await post(url, {
        content: steerText,
        clientSubmitId: nanoid(),
        deliveryMode: "steer",
    });
    expect(appended.statusCode).toBe(201);

    let seenIntentMessage = "";
    const gateway = new ModelGateway(
        buildDefaultModelProfile(fx.env),
        {
            async *streamChat(
                _endpoint: unknown,
                request: {
                    purpose: string;
                    messages: { role: string; content: { text?: string }[] }[];
                },
            ): AsyncIterable<ModelStreamChunk> {
                if (request.purpose !== "impactAnalysis") {
                    yield* emitText("brief");
                    return;
                }
                const raw =
                    request.messages.findLast((m) => m.role === "user")?.content[0]?.text ?? "{}";
                seenIntentMessage = (JSON.parse(raw) as { message: string }).message;
                yield* emitText(
                    JSON.stringify({
                        goal: steerText,
                        actions: [
                            {
                                kind: "modify",
                                description: steerText,
                                quote: steerText,
                                source: "explicit",
                                targetIds: [],
                            },
                        ],
                        targets: [],
                        constraints: [],
                        ambiguities: [],
                        conflicts: [],
                    }),
                );
            },
        } as never,
        { maxRetries: 0 },
    );
    const ctx = { ...(await loadOperationContext(db, projectId, operationId))!, workerId: "w-m01" };
    const intent = await prepareRuntimeIntent({
        db,
        ctx,
        env: fx.env,
        logger: fx.app.log,
        gateway,
        requestCeilings: undefined as unknown as ModelRequestCeilings,
    });
    const [instruction] = await db
        .select()
        .from(operationInstructions)
        .where(eq(operationInstructions.operationId, ctx.operation.id));
    expect(instruction?.status).toBe("merged");
    expect(seenIntentMessage).toContain(steerText);
    expect(intent?.ir?.actions.some((action) => action.quote === steerText)).toBe(true);
}, 60_000);

it("OD1: failing custom acceptance script from finish_build blocks version delivery in real sandbox", async () => {
    const prompt = "Build an overdue task tracking board with filters";
    const { projectId, operationId } = await submitBuild(prompt);
    const failingScript = [
        'import assert from "node:assert/strict";',
        "const base = process.env.AB_VERIFY_BASE_URL;",
        "const res = await fetch(`${base}/api/intent-missing-check-xyz`);",
        'assert.equal(res.status, 200, "expected feature endpoint");',
    ].join("\n");
    const gateway = new ModelGateway(
        buildDefaultModelProfile(fx.env),
        {
            async *streamChat(
                _endpoint: unknown,
                request: { purpose: string },
            ): AsyncIterable<ModelStreamChunk> {
                if (request.purpose === "impactAnalysis") {
                    yield* emitText(
                        JSON.stringify({
                            goal: prompt,
                            actions: [
                                {
                                    kind: "create",
                                    description: prompt,
                                    quote: prompt,
                                    source: "explicit",
                                    targetIds: [],
                                },
                            ],
                            targets: [],
                            constraints: [],
                            ambiguities: [],
                            conflicts: [],
                        }),
                    );
                    return;
                }
                if (request.purpose !== "coding") {
                    yield* emitText("brief");
                    return;
                }
                yield {
                    type: "tool_call_delta",
                    index: 0,
                    id: `finish-${nanoid(6)}`,
                    name: "finish_build",
                    argumentsDelta: JSON.stringify({
                        summary: "built",
                        acceptanceScript: failingScript,
                    }),
                };
                yield { type: "usage", usage: { prompt_tokens: 80, completion_tokens: 20 } };
                yield { type: "done", finishReason: "tool_calls" };
            },
        } as never,
        { maxRetries: 0 },
    );
    await executeAgentOperation(
        {
            db: fx.dbClient.db,
            env: {
                ...fx.env,
                AB_MODEL_ENDPOINTS_JSON: "[]",
                AB_MODEL_ROUTING_JSON: "{}",
                AB_DEFAULT_RUN_MAX_COST_USD: 10,
                AB_SANDBOX_PROVIDER: "local-docker",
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
    const [project] = await db.select().from(projects).where(eq(projects.publicId, projectId));
    expect(op?.status).toBe("failed");
    expect(project?.currentVersionId).toBeNull();
    const notices = await db.select().from(messages).where(eq(messages.operationId, op!.id));
    expect(
        notices.some((row) =>
            JSON.stringify(row.metadata ?? {}).includes("Acceptance verification failed"),
        ),
    ).toBe(true);
}, 180_000);

it("micro_edit verifyIntentScope accepts exact color/copy edit on selected element and rejects unrelated file writes", async () => {
    const provider = new LocalDockerSandboxProvider();
    const sandbox = await provider.provision({
        name: "micro-scope-test",
        image: "app-builder/sandbox-base:v1",
        kind: "build",
    });
    const path = "src/web/App.tsx";
    const before = '<main><button id="save">Save</button></main>';
    try {
        await provider.writeFiles!(sandbox.id, [{ path: `/workspace/${path}`, content: before }]);
        const baseFiles = [{ path, content: before }];
        const ref = { sourceFile: path, line: 1, col: 7, elementTag: "button", versionId: "v1" };
        const colorIntent: RuntimeIntent = {
            route: "micro_edit",
            visualEditRef: ref,
            verifiedSourcePath: path,
            verifiedEditRequest: "把选中的按钮颜色改为 #0000ff",
            ir: {
                goal: "改色",
                actions: [
                    {
                        kind: "modify",
                        description: "改色",
                        targetIds: [],
                        source: "explicit",
                        quote: "改成蓝色",
                    },
                ],
                targets: [],
                constraints: [],
                ambiguities: [],
            },
        };
        await provider.writeFiles!(sandbox.id, [
            {
                path: `/workspace/${path}`,
                content: '<main><button id="save" style={{color: "#0000ff"}}>Save</button></main>',
            },
        ]);
        expect(
            await verifyIntentScope({
                intent: colorIntent,
                baseFiles,
                provider,
                sandboxId: sandbox.id,
                workspaceRoot: "/workspace",
            }),
        ).toBeUndefined();

        await provider.writeFiles!(sandbox.id, [
            { path: "/workspace/src/web/Other.tsx", content: "export const x = 1;" },
        ]);
        expect(
            await verifyIntentScope({
                intent: colorIntent,
                baseFiles,
                provider,
                sandboxId: sandbox.id,
                workspaceRoot: "/workspace",
            }),
        ).toMatchObject({ ok: false });

        await provider.writeFiles!(sandbox.id, [
            { path: `/workspace/${path}`, content: '<main><button id="save">Save</button></main>' },
        ]);
        await provider.deleteFiles?.(sandbox.id, ["/workspace/src/web/Other.tsx"]);
    } finally {
        await provider.terminate(sandbox.id);
    }
}, 60_000);

function acceptanceScriptExpecting(expectedOk: boolean): string {
    return [
        'import assert from "node:assert/strict";',
        "const base = process.env.AB_VERIFY_BASE_URL;",
        "const body = await (await fetch(`${base}/api/ping`)).json();",
        `assert.deepStrictEqual(body, { ok: ${expectedOk} });`,
    ].join("\n");
}

async function runRepairScenario(options: { omitRepairScript: boolean; maxRepairRounds?: number }) {
    const prompt = "Build a task board with a health ping";
    const { projectId, operationId } = await submitBuild(prompt);
    let codingTurns = 0;
    const gateway = new ModelGateway(
        buildDefaultModelProfile(fx.env),
        {
            async *streamChat(
                _endpoint: unknown,
                request: { purpose: string },
            ): AsyncIterable<ModelStreamChunk> {
                if (request.purpose === "impactAnalysis") {
                    yield* emitText(
                        JSON.stringify({
                            goal: prompt,
                            actions: [
                                {
                                    kind: "create",
                                    description: prompt,
                                    quote: prompt,
                                    source: "explicit",
                                    targetIds: [],
                                },
                            ],
                            targets: [],
                            constraints: [],
                            ambiguities: [],
                            conflicts: [],
                        }),
                    );
                    return;
                }
                if (request.purpose !== "coding") {
                    yield* emitText("brief");
                    return;
                }
                codingTurns += 1;
                const isRepair = codingTurns > 1;
                yield {
                    type: "tool_call_delta",
                    index: 0,
                    id: `finish-${nanoid(6)}`,
                    name: "finish_build",
                    argumentsDelta: JSON.stringify({
                        summary: isRepair ? "Repair round summary" : "Initial build summary",
                        ...(!isRepair || !options.omitRepairScript
                            ? { acceptanceScript: acceptanceScriptExpecting(isRepair) }
                            : {}),
                    }),
                };
                yield { type: "usage", usage: { prompt_tokens: 80, completion_tokens: 20 } };
                yield { type: "done", finishReason: "tool_calls" };
            },
        } as never,
        { maxRetries: 0 },
    );
    await executeAgentOperation(
        {
            db: fx.dbClient.db,
            env: {
                ...fx.env,
                AB_MODEL_ENDPOINTS_JSON: "[]",
                AB_MODEL_ROUTING_JSON: "{}",
                AB_DEFAULT_RUN_MAX_COST_USD: 10,
                ...(options.maxRepairRounds !== undefined
                    ? { AB_MAX_REPAIR_ROUNDS: options.maxRepairRounds }
                    : {}),
                AB_SANDBOX_PROVIDER: "local-docker",
                AB_SANDBOX_IMAGE: "app-builder/sandbox-base:v1",
            },
            logger: fx.app.log,
            sandboxProvider: new LocalDockerSandboxProvider(),
            modelGateway: gateway,
        },
        { projectPublicId: projectId, operationPublicId: operationId },
    );
    return { projectId, operationId, codingTurns };
}

it("repair round replaces acceptanceScript and commit summary with its latest finish_build", async () => {
    const { projectId, operationId, codingTurns } = await runRepairScenario({
        omitRepairScript: false,
    });
    const db = fx.dbClient.db;
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    const [version] = await db
        .select()
        .from(projectVersions)
        .where(eq(projectVersions.operationId, op!.id));
    expect(codingTurns).toBe(2);
    expect(op?.status, op?.errorCode ?? undefined).toBe("succeeded");
    expect(version?.summary).toBe("Repair round summary");
    const [project] = await db.select().from(projects).where(eq(projects.publicId, projectId));
    expect(project?.currentVersionId).toBe(version?.id);
}, 240_000);

it("repair omission retains the previous failing script instead of bypassing it", async () => {
    const { operationId, codingTurns } = await runRepairScenario({
        omitRepairScript: true,
        maxRepairRounds: 1,
    });
    const db = fx.dbClient.db;
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    expect(codingTurns).toBe(2);
    expect(op?.status).toBe("failed");
    expect(op?.errorCode).toBe("REPAIR_BUDGET_EXHAUSTED");
}, 240_000);
