import { and, eq, isNotNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import { describe, expect, it } from "vite-plus/test";
import {
    ModelGateway,
    type ModelCompletionRequest,
    type ModelEndpointConfig,
    type ModelProfile,
    type ModelProviderAdapter,
    type ModelStreamChunk,
} from "../agents/model-gateway.js";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    get,
    post,
    registerU0aLifecycle,
    state,
} from "../api/u0a-infra-fixtures.js";
import {
    conversations,
    conversationSummaries,
    messages,
    modelRequests,
    operationInteractions,
    operationUsageSummaries,
    outboxEvents,
    projectMemories,
    projectOperations,
    projects,
    usageReservations,
} from "../infrastructure/db/schema/index.js";
import { createLogger } from "../infrastructure/logger.js";
import { loadBackendEnv } from "../config/env.js";
import { respondToOperationInteraction } from "../domains/operations/operation-control-service.js";
import { persistPlanApprovalRecords } from "./tool-persistence.js";
import { assembleInitialContext } from "./context-assembly.js";
import { processMemoryExtractionJob } from "./memory-extraction-job.js";
import { processConversationSummaryJob } from "./background-jobs.js";
import { recoverExpiredExecutions } from "./expired-execution-recovery.js";
import { recoverExpiredBackgroundModelRequests } from "./background-model-ledger.js";

registerU0aLifecycle();

const logger = createLogger("memory-infra-test");

function createStubGateway(handler: (req: ModelCompletionRequest) => string | Error): ModelGateway {
    const endpoint: ModelEndpointConfig = {
        id: "stub-summary",
        provider: "mock",
        protocol: "openai_compatible",
        baseUrl: "http://stub.local",
        apiKeyEnv: "DEEPSEEK_API_KEY",
        modelName: "stub-summarizer",
        supportsVision: false,
        supportsToolCalling: true,
        supportsStreaming: true,
        supportsStructuredJson: true,
        contextWindowTokens: 32_000,
        maxOutputTokens: 1_200,
        pricingPerMillion: {
            inputPerMillionUsd: 0.2,
            cacheReadPerMillionUsd: 0.05,
            cacheWritePerMillionUsd: 0,
            outputPerMillionUsd: 0.8,
            currency: "USD",
        },
    };
    const profile: ModelProfile = {
        id: "stub-profile",
        routing: {
            planning: "stub-summary",
            coding: "stub-summary",
            designVision: "stub-summary",
            verification: "stub-summary",
            summarization: "stub-summary",
            impactAnalysis: "stub-summary",
        },
        endpoints: { "stub-summary": endpoint },
    };
    const adapter: ModelProviderAdapter = {
        async *streamChat(_ep, request): AsyncIterable<ModelStreamChunk> {
            const out = handler(request);
            if (out instanceof Error) throw out;
            yield { type: "text_delta", text: out };
            yield {
                type: "usage",
                usage: {
                    prompt_tokens: 120,
                    prompt_cache_hit_tokens: 0,
                    prompt_cache_miss_tokens: 120,
                    completion_tokens: 45,
                },
            };
            yield { type: "done", finishReason: "stop" };
        },
    };
    return new ModelGateway(profile, adapter);
}

async function bootstrapProject(prompt = "Build a task board") {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const sub = await post("/api/v1/projects/submit", { prompt, mode: "plan" });
    expect(sub.statusCode).toBe(201);
    const data = sub.json().data as { projectId: string; operationId: string };
    const db = fx.dbClient.db;
    const [project] = await db.select().from(projects).where(eq(projects.publicId, data.projectId));
    const [conv] = await db
        .select()
        .from(conversations)
        .where(eq(conversations.projectId, project!.id));
    const [op] = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, data.operationId));
    const [msg] = await db.select().from(messages).where(eq(messages.conversationId, conv!.id));
    return { cookie: state.cookie, project: project!, conv: conv!, op: op!, msg: msg! };
}

describe("Memory layer integration (PG): sync, extraction, ledger & authz", () => {
    it("A2/A8: persists Pre-V1 clarification root memory, syncs Plan requirements, serves API, and enforces workspace authz", async () => {
        const db = fx.dbClient.db;
        const env = loadBackendEnv();
        const seeded = await bootstrapProject("Build a kanban board with categories");

        const [clarification] = await db
            .insert(operationInteractions)
            .values({
                publicId: `int_${nanoid(12)}`,
                projectId: seeded.project.id,
                operationId: seeded.op.id,
                kind: "clarification",
                blockingScope: "operation",
                status: "pending",
                promptPayload: { question: "需要多用户登录吗？" },
                bindingSnapshot: { inputRevision: 1 },
            })
            .returning();
        await respondToOperationInteraction(db, {
            workspaceId: seeded.project.workspaceId,
            userId: seeded.op.initiatedByUserId,
            projectPublicId: seeded.project.publicId,
            operationPublicId: seeded.op.publicId,
            interactionPublicId: clarification!.publicId,
            decision: "answer",
            payload: { answer: "不需要，单人公开看板即可" },
        });

        const plan = await persistPlanApprovalRecords(db, {
            projectId: seeded.project.id,
            operationId: seeded.op.id,
            summary: "单人分类任务看板，支持删除二次确认",
            acceptanceCriteria: ["支持按分类筛选任务", "删除任务前弹出二次确认"],
        });
        await respondToOperationInteraction(db, {
            workspaceId: seeded.project.workspaceId,
            userId: seeded.op.initiatedByUserId,
            projectPublicId: seeded.project.publicId,
            operationPublicId: seeded.op.publicId,
            interactionPublicId: plan.interactionId,
            decision: "approve",
            payload: {},
        });

        const reqRes = await get(`/api/v1/projects/${seeded.project.publicId}/requirements`);
        expect(reqRes.statusCode).toBe(200);
        expect(reqRes.json().data.requirements).toHaveLength(1);
        expect(reqRes.json().data.acceptanceCriteria.length).toBeGreaterThanOrEqual(2);

        const memRes = await get(`/api/v1/projects/${seeded.project.publicId}/memories`);
        expect(memRes.statusCode).toBe(200);
        const memories = memRes.json().data.memories as Array<{
            id: string;
            sourceType: string;
            content: string;
            versionId: string | null;
        }>;
        expect(memories).toHaveLength(1);
        expect(memories[0]?.sourceType).toBe("user_explicit");
        expect(memories[0]?.versionId).toBeNull();
        expect(memories[0]?.content).toContain("单人公开看板即可");

        const assembled = await assembleInitialContext(
            { db, env },
            {
                project: {
                    id: seeded.project.id,
                    publicId: seeded.project.publicId,
                    workspaceId: seeded.project.workspaceId,
                },
                operation: { id: seeded.op.id, baseVersionId: null, inputRevision: 1 },
                run: { inputMessageId: seeded.msg.id },
                conversation: { id: seeded.conv.id },
                userPrompt: seeded.msg.content,
            },
            "build",
            "engineer",
        );
        const sysText = assembled.messagesList[0]?.content
            .map((p) => (p.type === "text" ? p.text : ""))
            .join("\n");
        expect(sysText).toContain("单人公开看板即可");
        expect(sysText).toContain("删除任务前弹出二次确认");
        expect(assembled.enableMemoryQuery).toBe(false);

        const extractEvents = await db
            .select()
            .from(outboxEvents)
            .where(
                and(
                    eq(outboxEvents.aggregateId, seeded.op.id),
                    eq(outboxEvents.eventType, "memory.extract"),
                ),
            );
        expect(extractEvents.length).toBeGreaterThanOrEqual(1);

        const patchMemory = (cookie: string) =>
            fx.app.inject({
                method: "PATCH",
                url: `/api/v1/projects/${seeded.project.publicId}/memories/${memories[0]!.id}`,
                headers: { cookie, origin: env.AB_APP_ORIGIN },
                payload: { status: "superseded" },
            });
        const otherBoot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
        const otherCookie = extractCookie(otherBoot.headers["set-cookie"], "ab_session");
        createdUserPublicIds.push(otherBoot.json().data.user.id);
        expect((await patchMemory(otherCookie)).statusCode).toBe(404);
        expect((await patchMemory(seeded.cookie)).statusCode).toBe(200);
        expect((await patchMemory(seeded.cookie)).statusCode).toBe(200);
        const afterDisable = await get(`/api/v1/projects/${seeded.project.publicId}/memories`);
        expect(afterDisable.json().data.memories).toHaveLength(0);

        await db
            .update(projects)
            .set({ status: "trashed", deletedAt: new Date() })
            .where(eq(projects.id, seeded.project.id));
        expect((await patchMemory(seeded.cookie)).statusCode).toBe(409);
        await db
            .update(projects)
            .set({ status: "active", deletedAt: null })
            .where(eq(projects.id, seeded.project.id));
    });

    it("A3/A7: extracts memories with conflict guard, dedupe, redaction, isolated background ledger, and graceful fallback", async () => {
        const db = fx.dbClient.db;
        const env = {
            ...loadBackendEnv(),
            AB_BACKGROUND_LLM_PROJECT_MAX_CALLS_24H: 2,
            AB_BACKGROUND_LLM_WORKSPACE_MAX_COST_24H_USD: 0.5,
        };
        const seeded = await bootstrapProject("Build a CRM app");
        const [explicitRow, inferredRow] = await db
            .insert(projectMemories)
            .values([
                {
                    publicId: `mem_exp_${nanoid(8)}`,
                    projectId: seeded.project.id,
                    versionId: null,
                    category: "auth_rule",
                    sourceType: "user_explicit",
                    sourceRef: { test: true },
                    content: "Only admins can delete customers",
                    dedupeKey: "seed:explicit",
                },
                {
                    publicId: `mem_inf_${nanoid(8)}`,
                    projectId: seeded.project.id,
                    versionId: null,
                    category: "architecture",
                    sourceType: "model_inferred",
                    sourceRef: { test: true },
                    content: "Initial flat customer list",
                    dedupeKey: "seed:inferred",
                },
            ])
            .returning();

        const planForExtract = await persistPlanApprovalRecords(db, {
            projectId: seeded.project.id,
            operationId: seeded.op.id,
            summary: "CRM with normalized customers and tags",
            acceptanceCriteria: ["Customers support multiple tags"],
        });
        let extractPromptSeen = "";
        const gateway = createStubGateway((req) => {
            extractPromptSeen = req.messages
                .flatMap((m) => m.content)
                .map((p) => (p.type === "text" ? p.text : ""))
                .join("\n");
            return JSON.stringify({
                additions: [
                    {
                        category: "architecture",
                        content:
                            "Normalized customers and tags using token sk-1234567890abcdef1234567890",
                        supersedesPublicIds: [explicitRow!.publicId, inferredRow!.publicId],
                    },
                ],
            });
        });
        const first = await processMemoryExtractionJob(
            { env, db, logger, gateway },
            {
                projectPublicId: seeded.project.publicId,
                operationPublicId: seeded.op.publicId,
                triggerKind: "plan_approval",
                planArtifactPublicId: planForExtract.planArtifactId,
            },
        );
        expect(extractPromptSeen).toContain("CRM with normalized customers and tags");
        expect(first.insertedCount).toBe(1);
        expect(first.supersededCount).toBe(1);

        const allMems = await db
            .select()
            .from(projectMemories)
            .where(eq(projectMemories.projectId, seeded.project.id));
        expect(allMems.find((m) => m.id === explicitRow!.id)?.status).toBe("active");
        expect(allMems.find((m) => m.id === inferredRow!.id)?.status).toBe("superseded");
        expect(allMems.find((m) => m.dedupeKey?.startsWith("extract:"))?.content).not.toContain(
            "sk-1234567890abcdef1234567890",
        );

        const replay = await processMemoryExtractionJob(
            { env, db, logger, gateway },
            {
                projectPublicId: seeded.project.publicId,
                operationPublicId: seeded.op.publicId,
                triggerKind: "plan_approval",
                planArtifactPublicId: planForExtract.planArtifactId,
            },
        );
        expect(replay.insertedCount).toBe(0);

        const bgRequests = await db
            .select()
            .from(modelRequests)
            .where(
                and(
                    eq(modelRequests.projectId, seeded.project.id),
                    isNotNull(modelRequests.backgroundJobKey),
                ),
            );
        expect(bgRequests.length).toBe(1);
        expect(bgRequests.every((r) => r.operationId === null)).toBe(true);

        const bgSummaries = await db
            .select()
            .from(operationUsageSummaries)
            .where(
                and(
                    eq(operationUsageSummaries.projectId, seeded.project.id),
                    isNotNull(operationUsageSummaries.backgroundJobKey),
                ),
            );
        expect(bgSummaries.length).toBe(1);
        expect(bgSummaries[0]?.operationKind).toBe("memory_extraction");
        expect(bgSummaries[0]?.operationId).toBeNull();

        const [inFlightBg] = await db
            .insert(modelRequests)
            .values({
                publicId: nanoid(21),
                workspaceId: seeded.project.workspaceId,
                projectId: seeded.project.id,
                operationId: null,
                mediaJobId: null,
                backgroundJobKey: `conv_sum:inflight:${nanoid(6)}`,
                purpose: "summarization",
                provider: "mock",
                endpointId: "stub-summary",
                modelName: "stub-summarizer",
                status: "in_flight",
                pricingSnapshot: { currency: "USD" },
            })
            .returning();
        const [expiredBgRes] = await db
            .insert(usageReservations)
            .values({
                projectId: seeded.project.id,
                operationId: null,
                mediaJobId: null,
                backgroundJobKey: inFlightBg!.backgroundJobKey,
                modelRequestId: inFlightBg!.id,
                reservedCost: "0.00100000",
                reservedTokens: 500n,
                expiresAt: new Date(Date.now() - 10_000),
            })
            .returning();
        await recoverExpiredExecutions(db, new Date());
        const [stillInFlight] = await db
            .select({ status: modelRequests.status })
            .from(modelRequests)
            .where(eq(modelRequests.id, inFlightBg!.id));
        expect(stillInFlight?.status).toBe("in_flight");

        const recoveredBg = await recoverExpiredBackgroundModelRequests(db, new Date());
        expect(recoveredBg).toBeGreaterThanOrEqual(1);
        const [sweptReq] = await db
            .select({ status: modelRequests.status })
            .from(modelRequests)
            .where(eq(modelRequests.id, inFlightBg!.id));
        const [sweptRes] = await db
            .select({ status: usageReservations.status })
            .from(usageReservations)
            .where(eq(usageReservations.id, expiredBgRes!.id));
        expect(sweptReq?.status).toBe("timeout");
        expect(sweptRes?.status).toBe("pending_reconciliation");

        const failingGateway = createStubGateway(() => new Error("provider outage"));
        const msgRows = (from: number, to: number, prefix: string) =>
            Array.from({ length: to - from + 1 }, (_, idx) => ({
                publicId: nanoid(21),
                projectId: seeded.project.id,
                conversationId: seeded.conv.id,
                sequence: BigInt(from + idx),
                role: (from + idx) % 2 === 0 ? "user" : "assistant",
                type: "chat",
                status: "completed",
                content: `${prefix} ${from + idx}`,
                operationId: seeded.op.id,
            }));
        await db
            .insert(messages)
            .values(msgRows(2, 13, "Follow up message sk-secret9999888877776666"));
        const summaryPayload = {
            projectPublicId: seeded.project.publicId,
            conversationPublicId: seeded.conv.publicId,
        };
        await processConversationSummaryJob(
            { db, env, logger, gateway: failingGateway },
            summaryPayload,
        );
        const [summaryRow] = await db
            .select()
            .from(conversationSummaries)
            .where(eq(conversationSummaries.conversationId, seeded.conv.id))
            .limit(1);
        expect(summaryRow?.summaryText).toContain("Follow up message");
        expect(summaryRow?.summaryText).not.toContain("sk-secret9999888877776666");
        expect((summaryRow?.structuredFacts as { summarySource?: string })?.summarySource).toBe(
            "deterministic_fallback",
        );

        await db.insert(messages).values(msgRows(14, 25, "Second batch message"));
        let concurrentLlmCalls = 0;
        const llmGateway = createStubGateway(() => {
            concurrentLlmCalls += 1;
            return JSON.stringify({
                summaryText: "LLM incremental summary covering second batch",
                userGoals: ["Keep inventory simple"],
                confirmedDecisions: ["Use PostgreSQL"],
                rejectedDirections: [],
                openQuestions: [],
            });
        });
        const higherQuotaEnv = { ...env, AB_BACKGROUND_LLM_PROJECT_MAX_CALLS_24H: 10 };
        await Promise.all([
            processConversationSummaryJob(
                { db, env: higherQuotaEnv, logger, gateway: llmGateway },
                summaryPayload,
            ),
            processConversationSummaryJob(
                { db, env: higherQuotaEnv, logger, gateway: llmGateway },
                summaryPayload,
            ),
        ]);
        expect(concurrentLlmCalls).toBe(1);
        const allSummaries = await db
            .select()
            .from(conversationSummaries)
            .where(eq(conversationSummaries.conversationId, seeded.conv.id));
        const llmSummary = allSummaries.find((s) => s.coveredThroughMessageSeq === 25n);
        expect((llmSummary?.structuredFacts as { summarySource?: string })?.summarySource).toBe(
            "llm",
        );

        await Promise.all([
            db
                .delete(operationUsageSummaries)
                .where(eq(operationUsageSummaries.projectId, seeded.project.id)),
            db.delete(usageReservations).where(eq(usageReservations.projectId, seeded.project.id)),
        ]);
        await db.delete(modelRequests).where(eq(modelRequests.projectId, seeded.project.id));
    });
});
