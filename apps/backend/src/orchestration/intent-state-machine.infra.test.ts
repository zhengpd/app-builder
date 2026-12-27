import { nanoid } from "nanoid";
import { and, eq } from "drizzle-orm";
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
    agentExecutions,
    agentTasks,
    artifacts,
    operationInstructions,
    operationInteractions,
    projectOperations,
    projectRepositories,
    projectRequirements,
    projectVersions,
    projects,
} from "../infrastructure/db/schema/index.js";
import { InMemorySandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { loadOperationContext } from "./operation-loop.js";
import { executeAgentOperation } from "./operation-runner.js";
import {
    recoverExpiredExecutions,
    recoverOrphanedRunningOperations,
} from "./expired-execution-recovery.js";
import { prepareRuntimeIntent } from "./intent/runtime.js";
import { intentConfirmationBinding } from "./intent/runtime-fence.js";
import { buildDefaultModelProfile } from "./orchestration-helpers.js";
import type { ModelRequestCeilings } from "./model-attempt-ledger.js";

registerU0aLifecycle();

function emitText(text: string) {
    return [
        { type: "text_delta", text },
        { type: "usage", usage: { prompt_tokens: 60, completion_tokens: 20 } },
        { type: "done", finishReason: "stop" },
    ] as const;
}

async function submitBuild(prompt: string) {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const res = await post("/api/v1/projects/submit", { mode: "build", prompt });
    expect(res.statusCode).toBe(201);
    return res.json().data as { projectId: string; operationId: string };
}

function runDeps(gateway: ModelGateway) {
    return {
        db: fx.dbClient.db,
        env: {
            ...fx.env,
            AB_MODEL_ENDPOINTS_JSON: "[]",
            AB_MODEL_ROUTING_JSON: "{}",
            AB_DEFAULT_RUN_MAX_COST_USD: 10,
        },
        logger: fx.app.log,
        sandboxProvider: new InMemorySandboxProvider(),
        modelGateway: gateway,
    };
}

function conflictGateway() {
    const requirementText = "公开工具不得要求登录";
    const candidateFor = (prompt: string, multi: boolean) => ({
        goal: prompt,
        actions: multi
            ? [
                  {
                      kind: "add",
                      description: "增加强制登录",
                      targetIds: [],
                      source: "explicit",
                      quote: "增加强制登录",
                  },
                  {
                      kind: "modify",
                      description: "把首页改成深色",
                      targetIds: [],
                      source: "explicit",
                      quote: "把首页改成深色",
                  },
              ]
            : [
                  {
                      kind: "add",
                      description: "增加强制登录",
                      targetIds: [],
                      source: "explicit",
                      quote: "增加强制登录",
                  },
              ],
        targets: [],
        constraints: multi
            ? [
                  {
                      kind: "preserve",
                      description: "保留公开访问",
                      targetIds: [],
                      source: "explicit",
                      quote: "公开",
                  },
              ]
            : [],
        ambiguities: [],
        conflicts: [],
    });
    let calls = 0;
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
                if (request.purpose === "impactAnalysis") {
                    calls += 1;
                    const raw =
                        request.messages.findLast((m) => m.role === "user")?.content[0]?.text ??
                        "{}";
                    const parsed = JSON.parse(raw) as {
                        message: string;
                        evidence: { text: string }[];
                    };
                    const evidenceIndex = parsed.evidence.findIndex((e) =>
                        e.text.includes(requirementText),
                    );
                    const base = candidateFor(parsed.message, parsed.message.includes("深色"));
                    const candidate = {
                        ...base,
                        conflicts: [
                            {
                                description: "访问约束冲突",
                                quote: "增加强制登录",
                                evidenceIndex: Math.max(0, evidenceIndex),
                                evidenceQuote: requirementText,
                            },
                        ],
                    };
                    yield* emitText(JSON.stringify(candidate));
                    return;
                }
                yield* emitText("brief");
            },
        } as never,
        { maxRetries: 0 },
    );
    return { gateway, count: () => calls };
}

async function seedPublicRequirement(projectPublicId: string) {
    const [project] = await fx.dbClient.db
        .select()
        .from(projects)
        .where(eq(projects.publicId, projectPublicId));
    await fx.dbClient.db.insert(projectRequirements).values({
        publicId: nanoid(21),
        projectId: project!.id,
        logicalKey: `req-${nanoid(6)}`,
        revision: 1,
        title: "公开访问约束",
        description: "公开工具不得要求登录",
        sourceType: "user",
    });
}

it("OD2/OD3: rejects scope confirmation without cancelling, closes single target without re-confirming, and blocks clarify reject", async () => {
    const { projectId, operationId } = await submitBuild("给公开工具增加强制登录");
    await seedPublicRequirement(projectId);
    const { gateway, count } = conflictGateway();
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
    expect(interaction?.kind).toBe("scope_change_confirmation");
    const url = `/api/v1/projects/${projectId}/operations/${operationId}/interactions/${interaction!.publicId}/respond`;

    const answerNotAllowed = await post(url, { decision: "answer", payload: {} });
    expect(answerNotAllowed.statusCode).toBe(400);
    const rejected = await post(url, { decision: "reject", payload: {} });
    expect(rejected.statusCode).toBe(200);
    const [afterReject] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    expect(afterReject?.status).toBe("preparing");
    expect(afterReject?.errorCode).toBeNull();

    await executeAgentOperation(runDeps(gateway), target);
    const [done] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    const [project] = await db.select().from(projects).where(eq(projects.publicId, projectId));
    expect(done?.status, done?.errorCode ?? undefined).toBe("succeeded");
    expect(project?.currentVersionId).toBeNull();
    expect(
        await db.select().from(projectVersions).where(eq(projectVersions.operationId, done!.id)),
    ).toHaveLength(0);
    expect(
        await db.select().from(artifacts).where(eq(artifacts.sourceOperationId, done!.id)),
    ).toHaveLength(0);
    const allInteractions = await db
        .select()
        .from(operationInteractions)
        .where(eq(operationInteractions.operationId, done!.id));
    expect(allInteractions).toHaveLength(1);
    expect(allInteractions[0]?.status).toBe("rejected");
    expect(count()).toBe(2);
}, 60_000);

it("OD2 multi-action: resume after rejecting intent confirmation keeps remaining explicit targets", async () => {
    const prompt = "给公开工具增加强制登录，并把首页改成深色";
    const { projectId, operationId } = await submitBuild(prompt);
    await seedPublicRequirement(projectId);
    const { gateway } = conflictGateway();
    const target = { projectPublicId: projectId, operationPublicId: operationId };
    await executeAgentOperation(runDeps(gateway), target);
    const db = fx.dbClient.db;
    const [interaction] = await db
        .select()
        .from(operationInteractions)
        .where(
            and(
                eq(operationInteractions.operationId, await readOpId(operationId)),
                eq(operationInteractions.status, "pending"),
            ),
        );
    const rejected = await post(
        `/api/v1/projects/${projectId}/operations/${operationId}/interactions/${interaction!.publicId}/respond`,
        { decision: "reject", payload: {} },
    );
    expect(rejected.statusCode).toBe(200);
    const workerId = `w-multi-${nanoid(6)}`;
    await db
        .update(projectOperations)
        .set({ status: "running", workerId, workerLeaseExpiresAt: new Date(Date.now() + 120_000) })
        .where(eq(projectOperations.publicId, operationId));
    const ctx = { ...(await loadOperationContext(db, projectId, operationId))!, workerId };
    const intent = await prepareRuntimeIntent({
        db,
        ctx,
        env: fx.env,
        logger: fx.app.log,
        gateway,
        requestCeilings: undefined as unknown as ModelRequestCeilings,
    });
    expect(intent).not.toBeNull();
    expect(intent?.route).not.toBe("explain_only");
    const quotes = intent?.ir?.actions.map((a) => a.quote) ?? [];
    expect(quotes.some((q) => q?.includes("增加强制登录"))).toBe(false);
    expect(quotes.some((q) => q?.includes("把首页改成深色"))).toBe(true);
    expect(
        intent?.ir?.constraints.some(
            (c) => c.kind === "forbid" && c.description.includes("增加强制登录"),
        ),
    ).toBe(true);
}, 60_000);

async function readOpId(operationPublicId: string) {
    const [row] = await fx.dbClient.db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationPublicId));
    return row!.id;
}

it("OD3: clarification interaction rejects reject attempts with 400 and stays answerable", async () => {
    const { projectId, operationId } = await submitBuild("怎么部署这个应用？");
    const db = fx.dbClient.db;
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    const [interaction] = await db
        .insert(operationInteractions)
        .values({
            publicId: nanoid(21),
            projectId: op!.projectId,
            operationId: op!.id,
            kind: "clarification",
            blockingScope: "operation",
            status: "pending",
            promptPayload: { question: "请确认目标环境" },
            bindingSnapshot: { inputRevision: op!.inputRevision },
        })
        .returning();
    await db
        .update(projectOperations)
        .set({ status: "waiting_for_user" })
        .where(eq(projectOperations.id, op!.id));
    const url = `/api/v1/projects/${projectId}/operations/${operationId}/interactions/${interaction!.publicId}/respond`;
    const rejectRes = await post(url, { decision: "reject", payload: {} });
    expect(rejectRes.statusCode).toBe(400);
    const answerRes = await post(url, { decision: "answer", payload: { answer: "Linux 单机" } });
    expect(answerRes.statusCode).toBe(200);
}, 60_000);

it("M15: loadStartedRoute ignores old-revision cancelled explain task and re-recognizes new merged instruction", async () => {
    const { projectId, operationId } = await submitBuild("数据如何保存？");
    const db = fx.dbClient.db;
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    const workerId = `w-stale-${nanoid(6)}`;
    await db
        .update(projectOperations)
        .set({
            status: "running",
            startedAt: new Date(),
            inputRevision: 2,
            workerId,
            workerLeaseExpiresAt: new Date(Date.now() + 120_000),
        })
        .where(eq(projectOperations.id, op!.id));
    await db.insert(agentTasks).values({
        publicId: nanoid(21),
        projectId: op!.projectId,
        runId: op!.id,
        role: "engineer",
        kind: "analyze",
        title: "Answer Project Question",
        goal: "旧只读问题",
        status: "cancelled",
        inputRevision: 1,
        startedAt: new Date(),
    });
    let semanticCalled = false;
    const gateway = new ModelGateway(
        buildDefaultModelProfile(fx.env),
        {
            async *streamChat() {
                semanticCalled = true;
                yield* emitText(
                    JSON.stringify({
                        goal: "新增搜索",
                        actions: [
                            {
                                kind: "add",
                                description: "增加搜索",
                                quote: "增加搜索",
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
    const ctx = { ...(await loadOperationContext(db, projectId, operationId))!, workerId };
    const intent = await prepareRuntimeIntent({
        db,
        ctx,
        env: fx.env,
        logger: fx.app.log,
        gateway,
        requestCeilings: undefined as unknown as ModelRequestCeilings,
    });
    expect(semanticCalled).toBe(true);
    expect(intent?.route).not.toBe("explain_only");
}, 60_000);

it("M14: recovery treats read-only Build without workspace snapshot as resumable/paused, keeps write Build failed", async () => {
    const db = fx.dbClient.db;
    const readOnly = await submitBuild("数据如何保存？");
    const writeBuild = await submitBuild("继续调整业务逻辑");
    const past = new Date(Date.now() - 60_000);

    const [readOp] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, readOnly.operationId));
    await db
        .update(projectOperations)
        .set({ status: "pausing", workerId: "dead-w", workerLeaseExpiresAt: past })
        .where(eq(projectOperations.id, readOp!.id));
    const [task] = await db
        .insert(agentTasks)
        .values({
            publicId: nanoid(21),
            projectId: readOp!.projectId,
            runId: readOp!.id,
            role: "engineer",
            kind: "analyze",
            title: "Answer",
            goal: "q",
            status: "running",
            inputRevision: 1,
            startedAt: new Date(),
        })
        .returning();
    await db.insert(agentExecutions).values({
        publicId: nanoid(21),
        projectId: readOp!.projectId,
        runId: readOp!.id,
        taskId: task!.id,
        attemptNumber: 1,
        status: "running",
        leaseExpiresAt: past,
        heartbeatAt: past,
        modelProfileSnapshot: {},
        roleVersion: "engineer-v1.0.0",
        toolsetVersion: "toolset-v1.0.0",
    });

    const [writeOp] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, writeBuild.operationId));
    await db
        .update(projectOperations)
        .set({
            status: "running",
            workerId: "dead-w2",
            workerLeaseExpiresAt: past,
            updatedAt: past,
        })
        .where(eq(projectOperations.id, writeOp!.id));
    await db.insert(agentTasks).values({
        publicId: nanoid(21),
        projectId: writeOp!.projectId,
        runId: writeOp!.id,
        role: "engineer",
        kind: "implement",
        title: "Implement",
        goal: "w",
        status: "cancelled",
        inputRevision: 1,
        startedAt: new Date(),
    });

    await recoverExpiredExecutions(db);
    await recoverOrphanedRunningOperations(db);
    const [afterRead] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.id, readOp!.id));
    const [afterWrite] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.id, writeOp!.id));
    expect(["paused", "preparing"]).toContain(afterRead?.status);
    expect(afterRead?.errorCode).toBeNull();
    expect(afterWrite?.status).toBe("failed");
}, 60_000);

it("M13: late instruction after succeeded Build deterministically writes deferred_after_commit and excludes from context", async () => {
    const { projectId, operationId } = await submitBuild("数据如何保存？");
    const db = fx.dbClient.db;
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    await db
        .update(projectOperations)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(projectOperations.id, op!.id));
    const [repo] = await db
        .select()
        .from(projectRepositories)
        .where(eq(projectRepositories.projectId, op!.projectId))
        .limit(1);
    await db.insert(projectVersions).values({
        publicId: nanoid(21),
        projectId: op!.projectId,
        versionNumber: 1n,
        repositoryId: repo!.id,
        commitOid: "a".repeat(40),
        gitRef: "refs/heads/test",
        operationId: op!.id,
        runtimeManifest: {},
        summary: "Committed version",
    });
    const url = `/api/v1/projects/${projectId}/operations/${operationId}/instructions`;
    const clientSubmitId = nanoid();
    const first = await post(url, {
        content: "交付完成后的补充说明",
        clientSubmitId,
        deliveryMode: "steer",
    });
    expect(first.statusCode).toBe(201);
    expect(first.json().data.status).toBe("deferred_after_commit");
    const replay = await post(url, {
        content: "交付完成后的补充说明",
        clientSubmitId,
        deliveryMode: "steer",
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json().data.id).toBe(first.json().data.id);
    const rows = await db
        .select()
        .from(operationInstructions)
        .where(eq(operationInstructions.operationId, op!.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("deferred_after_commit");
}, 60_000);

it("late instruction after read-only succeeded Build is cancelled without false delivery claim", async () => {
    const { projectId, operationId } = await submitBuild("数据如何保存？");
    const db = fx.dbClient.db;
    await db
        .update(projectOperations)
        .set({ status: "succeeded", finishedAt: new Date() })
        .where(eq(projectOperations.publicId, operationId));
    const response = await post(
        `/api/v1/projects/${projectId}/operations/${operationId}/instructions`,
        {
            content: "补充说明",
            clientSubmitId: nanoid(),
            deliveryMode: "steer",
        },
    );
    expect(response.statusCode).toBe(201);
    expect(response.json().data.status).toBe("cancelled");
    const { messages } = await import("../infrastructure/db/schema/index.js");
    const receipts = await db
        .select()
        .from(messages)
        .where(
            eq(
                messages.operationId,
                (
                    await db
                        .select()
                        .from(projectOperations)
                        .where(eq(projectOperations.publicId, operationId))
                )[0]!.id,
            ),
        );
    expect(receipts.some((row) => row.content.includes("未产生正式交付版本"))).toBe(true);
    expect(receipts.some((row) => row.content.includes("正式交付已先完成"))).toBe(false);
}, 60_000);

it("cancelUnresolvedInstructions emits SSE-schema-valid receipt events including >5 batch summary", async () => {
    const { sseEventSchema } = await import("@app-builder/contracts");
    const { cancelUnresolvedInstructions } = await import("./instruction-revisions.js");
    const { operationEvents } = await import("../infrastructure/db/schema/index.js");
    const { projectId, operationId } = await submitBuild("把提交按钮改成蓝色");
    const db = fx.dbClient.db;
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    for (let i = 0; i < 6; i += 1) {
        const r = await post(
            `/api/v1/projects/${projectId}/operations/${operationId}/instructions`,
            {
                content: `待处理指令 ${i} ${nanoid(4)}`,
                clientSubmitId: nanoid(),
                deliveryMode: "steer",
            },
        );
        expect(r.statusCode).toBe(201);
    }
    await db.transaction(async (tx) => {
        await cancelUnresolvedInstructions(tx, op!.id, new Date());
    });
    const events = (
        await db.select().from(operationEvents).where(eq(operationEvents.operationId, op!.id))
    ).filter(
        (row) =>
            row.eventType === "message.completed" &&
            (row.payload as { messageType?: string }).messageType === "chat" &&
            JSON.stringify(row.payload).includes("取消"),
    );
    expect(events.length).toBeGreaterThanOrEqual(1);
    for (const row of events) {
        const payload = (row.payload ?? {}) as Record<string, unknown>;
        const envelope = {
            operationId: op!.publicId,
            ...payload,
            type: row.eventType,
            protocolVersion: 1,
            eventCursor: `${op!.publicId}:${row.sequence}`,
            timestamp: row.createdAt.toISOString(),
        };
        expect(sseEventSchema.safeParse(envelope).success).toBe(true);
    }
});
