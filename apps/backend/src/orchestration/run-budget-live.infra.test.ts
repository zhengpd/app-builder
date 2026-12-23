import { nanoid } from "nanoid";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { MockModelProviderAdapter, ModelGateway } from "../agents/model-gateway.js";
import { createPreviewSession } from "../domains/previews/preview-service.js";
import {
    commitFilesToRef,
    initBareRepo,
    readFileContent,
} from "../infrastructure/git/bare-repo-manager.js";
import { resolveRepoDir } from "../infrastructure/git/repo-paths.js";
import { createSandboxProvider } from "../infrastructure/sandbox/create-sandbox-provider.js";
import { generateFullstackTemplateFiles } from "../infrastructure/sandbox/template-scaffold.js";
import { PreviewRuntimeManager } from "../preview-proxy/preview-runtime-manager.js";
import { buildDefaultModelProfile, commitVerifiedBuildToVersion } from "./orchestration-helpers.js";
import { and, desc, eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    post,
    registerU0aLifecycle,
    state,
} from "../api/u0a-infra-fixtures.js";
import {
    agentToolCalls,
    deliveryCandidates,
    messages,
    modelRequests,
    operationUsageSummaries,
    projectOperations,
    projectVersions,
    projectRepositories,
    projects,
    conversations,
} from "../infrastructure/db/schema/index.js";
import { LocalDockerSandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { executeAgentOperation } from "./operation-runner.js";
import { readRunUsage } from "./model-attempt-ledger.js";

const optedIn = process.env.AB_TEST_LIVE_BUDGET === "1";
const historical = process.env.AB_TEST_HISTORICAL_PREVIEW === "1";
const liveDuration = process.env.AB_TEST_LIVE_EXTENDED === "1" ? 420 : 180;
const liveCost = process.env.AB_TEST_LIVE_EXTENDED === "1" ? 0.5 : 0.25;
if (optedIn || historical) registerU0aLifecycle();

function formatErrorDetail(metadata: unknown): string | undefined {
    const detail = (metadata as { errorDetail?: unknown } | null | undefined)?.errorDetail;
    return typeof detail === "string" ? detail.slice(0, 400) : undefined;
}

async function logLiveBuildDiagnostics(
    db: Parameters<typeof readRunUsage>[0],
    operationDbId: bigint,
    operation:
        | {
              status: string;
              phase: string | null;
              errorCode: string | null;
              budgetSnapshot: unknown;
          }
        | undefined,
    usageSummary: { totalCost?: string; hasPendingReconciliation?: boolean } | undefined,
    attempts: Array<{ usageSource: string }>,
) {
    const [tools, ledger, recent, ops] = await Promise.all([
        db
            .select({ toolName: agentToolCalls.toolName, status: agentToolCalls.status })
            .from(agentToolCalls)
            .where(eq(agentToolCalls.operationId, operationDbId)),
        readRunUsage(db, operationDbId),
        db
            .select()
            .from(agentToolCalls)
            .where(eq(agentToolCalls.operationId, operationDbId))
            .orderBy(desc(agentToolCalls.sequence))
            .limit(12),
        db
            .select({ projectId: projectOperations.projectId })
            .from(projectOperations)
            .where(eq(projectOperations.id, operationDbId)),
    ]);
    const noticeRow = ops[0]?.projectId
        ? (
              await db
                  .select({ metadata: messages.metadata })
                  .from(messages)
                  .where(
                      and(
                          eq(messages.projectId, ops[0].projectId),
                          eq(messages.type, "error_notice"),
                      ),
                  )
                  .limit(1)
          )[0]
        : undefined;
    const toolCounts: Record<string, number> = {};
    for (const row of tools) toolCounts[row.toolName] = (toolCounts[row.toolName] ?? 0) + 1;
    console.info(
        "[live Build]",
        JSON.stringify({
            status: operation?.status,
            failedPhase: operation?.phase,
            errorCode: operation?.errorCode,
            errorDetail: formatErrorDetail(noticeRow?.metadata),
            requests: attempts.length,
            reportedUsage: attempts.filter((attempt) => attempt.usageSource === "reported").length,
            costUsd: usageSummary?.totalCost,
            ledgerCostUsd: ledger.cost,
            ledgerRequests: ledger.requests,
            hasPendingReconciliation: usageSummary?.hasPendingReconciliation,
            budget: operation?.budgetSnapshot,
            toolCounts,
            recentTools: recent.reverse().map((row) => {
                const args = row.sanitizedArgs as Record<string, unknown>;
                return {
                    tool: row.toolName,
                    status: row.status,
                    path: typeof args?.path === "string" ? args.path : undefined,
                    durationMs: row.durationMs === null ? null : Number(row.durationMs),
                    errorCode: row.errorCode,
                };
            }),
        }),
    );
}

it.skipIf(!optedIn)(
    "generates and verifies a multi-page application with a real model and a bounded Run",
    async () => {
        const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
        state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
        createdUserPublicIds.push(boot.json().data.user.id);
        const defaultPrompt = [
            "Build a synthetic inventory and reorder dashboard for a fictional stationery shop.",
            "Include an overview, searchable inventory, suppliers, and reorder views.",
            "Use browser local storage for edits, with sample products and suppliers.",
            "Allow editing stock, set reorder thresholds, and flag low-stock products.",
            "Use typed React state and a compact SVG stock chart. Keep the existing platform server and build configuration.",
            "Use only the supplied template dependencies and no external services.",
        ].join(" ");
        const prompt = process.env.AB_TEST_LIVE_PROMPT ?? defaultPrompt;
        const submit = await post("/api/v1/projects/submit", { mode: "build", prompt });
        expect(submit.statusCode).toBe(201);
        const { projectId, operationId } = submit.json().data;
        const db = fx.dbClient.db;
        const [initial] = await db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.publicId, operationId));
        expect(initial).toBeDefined();
        try {
            expect(Boolean(fx.env.DEEPSEEK_API_KEY)).toBe(true);
            await executeAgentOperation(
                {
                    db,
                    env: {
                        ...fx.env,
                        AB_MODEL_ENDPOINTS_JSON: "[]",
                        AB_MODEL_ROUTING_JSON: "{}",
                        AB_DEFAULT_RUN_MAX_COST_USD: liveCost,
                        AB_DEFAULT_RUN_MAX_DURATION_SECONDS: liveDuration,
                        AB_SANDBOX_IMAGE: "app-builder/sandbox-base:v1",
                    },
                    logger: fx.app.log,
                    sandboxProvider: new LocalDockerSandboxProvider(),
                },
                { projectPublicId: projectId, operationPublicId: operationId },
            );
            const [operation] = await db
                .select()
                .from(projectOperations)
                .where(eq(projectOperations.publicId, operationId));
            const [project] = await db
                .select()
                .from(projects)
                .where(eq(projects.publicId, projectId));
            const attempts = await db
                .select()
                .from(modelRequests)
                .where(eq(modelRequests.operationId, initial!.id));
            const [usage] = await db
                .select()
                .from(operationUsageSummaries)
                .where(eq(operationUsageSummaries.operationId, initial!.id));
            await logLiveBuildDiagnostics(db, initial!.id, operation, usage, attempts);
            const snapshot = operation?.budgetSnapshot as {
                policy_version?: number;
                max_cost?: number;
                duration_limit_ms?: number;
                request_limit?: number;
                elapsed_ms?: number;
                active_since_ms?: number;
            } | null;
            expect(snapshot?.policy_version).toBe(2);
            expect(operation?.errorCode).not.toBe("PLATFORM_INSTRUMENTATION_FAILED");
            expect(attempts.some((attempt) => attempt.usageSource === "reported")).toBe(true);
            if (operation?.status === "succeeded") {
                expect(project?.currentVersionId).toBeTruthy();
            } else if (operation?.errorCode === "BUDGET_EXCEEDED") {
                const ledger = await readRunUsage(db, initial!.id);
                const activeMs =
                    (snapshot.elapsed_ms ?? 0) +
                    (snapshot.active_since_ms
                        ? Math.max(0, Date.now() - snapshot.active_since_ms)
                        : 0);
                const budgetHit =
                    ledger.cost >= snapshot.max_cost! ||
                    activeMs >= snapshot.duration_limit_ms! ||
                    ledger.requests >= snapshot.request_limit!;
                expect(budgetHit, "BUDGET_EXCEEDED must correspond to a real budget limit").toBe(
                    true,
                );
            }
        } finally {
            await clearFixtureVerificationReferences(initial!.projectId);
            await db
                .delete(operationUsageSummaries)
                .where(eq(operationUsageSummaries.operationId, initial!.id));
        }
    },
    (liveDuration + 30) * 1_000,
);

async function clearFixtureVerificationReferences(projectId: bigint) {
    const db = fx.dbClient.db;
    await db.transaction(async (tx) => {
        await tx
            .update(projectVersions)
            .set({ acceptanceSetId: null })
            .where(eq(projectVersions.projectId, projectId));
        await tx
            .update(deliveryCandidates)
            .set({ acceptanceSetId: null, latestVerificationRunId: null })
            .where(eq(deliveryCandidates.projectId, projectId));
    });
}

const historicalApp = `import React from "react";
type LoadState = "ready";
export function App() {
    const [state] = React.useState<LoadState>("ready");
    return <main><svg viewBox="0 0 10 10"><path d="M0 0" /></svg>{state}</main>;
}
`;

function readHistoricalViteFixture(): string {
    const source = execFileSync(
        "git",
        ["show", "912fc8f:apps/backend/src/infrastructure/sandbox/template-files.ts"],
        { encoding: "utf8" },
    );
    const parsed = ts.createSourceFile("template-files.ts", source, ts.ScriptTarget.Latest, true);
    const variable = parsed.statements
        .filter(ts.isVariableStatement)
        .flatMap((statement) => [...statement.declarationList.declarations])
        .find((item) => item.name.getText() === "TEMPLATE_VITE_CONFIG_SOURCE");
    if (!variable?.initializer || !ts.isNoSubstitutionTemplateLiteral(variable.initializer)) {
        throw new Error("Historical Visual Edit fixture is unavailable");
    }
    return variable.initializer.text;
}

async function seedHistoricalVersion(projectId: string, operationId: string) {
    const db = fx.dbClient.db;
    const [project] = await db.select().from(projects).where(eq(projects.publicId, projectId));
    const [operation] = await db
        .update(projectOperations)
        .set({ status: "running" })
        .where(eq(projectOperations.publicId, operationId))
        .returning();
    const [repository] = await db
        .select()
        .from(projectRepositories)
        .where(eq(projectRepositories.projectId, project!.id));
    const repoDir = resolveRepoDir(fx.env.AB_DATA_ROOT, repository!.repositoryKey);
    await initBareRepo(repoDir);
    const originalConfig = readHistoricalViteFixture();
    const files = generateFullstackTemplateFiles({
        projectName: "Historical fixture",
        authEnabled: false,
    }).map((file) => ({
        path: file.path,
        content:
            file.path === "vite.config.ts"
                ? originalConfig
                : file.path === "src/web/App.tsx"
                  ? historicalApp
                  : file.content,
    }));
    const commit = await commitFilesToRef({
        repoDir,
        ref: "refs/heads/main",
        message: "Legacy fixture",
        files,
    });
    const version = await commitVerifiedBuildToVersion(db, {
        projectId: project!.id,
        operationId: operation!.id,
        repositoryId: repository!.id,
        commitOid: commit.commitSha,
        gitRef: "refs/heads/main",
        baseVersionId: null,
        expectedCurrentVersionId: null,
        imageDigest: "app-builder/sandbox-base:v1",
        summary: "Legacy fixture",
    });
    return { project: project!, version, repoDir, commitOid: commit.commitSha, originalConfig };
}

it.skipIf(!historical)(
    "cold starts the historical preview and rebuilds the project without altering the historical template",
    async () => {
        const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
        state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
        createdUserPublicIds.push(boot.json().data.user.id);
        const submitted = await post("/api/v1/projects/submit", {
            prompt: "Historical fixture",
            mode: "build",
        });
        expect(submitted.statusCode).toBe(201);
        const { projectId, operationId } = submitted.json().data;
        const fixture = await seedHistoricalVersion(projectId, operationId);
        const db = fx.dbClient.db;
        const env = {
            ...fx.env,
            AB_SANDBOX_PROVIDER: "opensandbox" as const,
            AB_OPENSANDBOX_URL: "http://127.0.0.1:8080",
            AB_SANDBOX_IMAGE: "app-builder/sandbox-base:v1",
        };
        const provider = createSandboxProvider(env);
        const created: string[] = [];
        const provision = provider.provision.bind(provider);
        provider.provision = async (spec) => {
            const instance = await provision(spec);
            created.push(instance.id);
            return instance;
        };
        let nextId: bigint | undefined;
        try {
            const dto = await createPreviewSession(db, env, {
                workspaceId: fixture.project.workspaceId,
                projectPublicId: projectId,
                kind: "historical",
                versionId: fixture.version.versionId,
            });
            const runtime = new PreviewRuntimeManager({
                db,
                env,
                logger: fx.app.log,
                sandboxProvider: provider,
            });
            const record = await runtime.resolvePreviewBySubdomain(
                new URL(dto.originUrl).hostname.split(".")[0]!,
            );
            expect(record).not.toBeNull();
            const endpoint = await runtime.ensureRunningEndpoint(record!);
            const response = await fetch(endpoint);
            expect(response.ok).toBe(true);
            expect(await response.text()).toContain("__ab/visual-edit-bridge.js");

            const [conversation] = await db
                .select()
                .from(conversations)
                .where(eq(conversations.projectId, fixture.project.id));
            const amendment = await post(
                `/api/v1/projects/${projectId}/conversations/${conversation!.publicId}/messages`,
                {
                    content: "Change the status label to reviewed",
                    mode: "build",
                    clientMessageId: nanoid(21),
                },
            );
            expect(amendment.statusCode).toBe(202);
            const nextOperationId = amendment.json().data.operationId;
            expect(typeof nextOperationId).toBe("string");
            let codingTurns = 0;
            const gateway = new ModelGateway(
                buildDefaultModelProfile(env),
                new MockModelProviderAdapter((_endpoint, request) => {
                    if (request.purpose !== "coding") {
                        return [
                            { type: "text_delta", text: "Update the status label." },
                            { type: "done", finishReason: "stop" },
                        ];
                    }
                    codingTurns += 1;
                    const args =
                        codingTurns === 1
                            ? {
                                  path: "src/web/App.tsx",
                                  content: historicalApp.replace("{state}", "{state} reviewed"),
                              }
                            : { summary: "Reviewed label" };
                    return [
                        {
                            type: "tool_call_delta",
                            index: 0,
                            id: `live-tool-${codingTurns}`,
                            name: codingTurns === 1 ? "fs_write_file" : "finish_build",
                            argumentsDelta: JSON.stringify(args),
                        },
                        { type: "usage", usage: { prompt_tokens: 10, completion_tokens: 10 } },
                        { type: "done", finishReason: "tool_calls" },
                    ];
                }),
                { maxRetries: 0 },
            );
            const [next] = await db
                .select()
                .from(projectOperations)
                .where(eq(projectOperations.publicId, nextOperationId));
            nextId = next?.id;
            await executeAgentOperation(
                { db, env, logger: fx.app.log, sandboxProvider: provider, modelGateway: gateway },
                { projectPublicId: projectId, operationPublicId: nextOperationId },
            );
            const [updated] = await db
                .select()
                .from(projectOperations)
                .where(eq(projectOperations.publicId, nextOperationId));
            expect(updated?.status, updated?.errorCode ?? undefined).toBe("succeeded");
            const versions = await db
                .select()
                .from(projectVersions)
                .where(eq(projectVersions.projectId, fixture.project.id));
            expect(versions).toHaveLength(2);
            expect(
                await readFileContent(fixture.repoDir, fixture.commitOid, "vite.config.ts"),
            ).toBe(fixture.originalConfig);
        } finally {
            await Promise.allSettled(created.map((id) => provider.terminate(id)));
            await clearFixtureVerificationReferences(fixture.project.id);
            if (nextId)
                await db
                    .delete(operationUsageSummaries)
                    .where(eq(operationUsageSummaries.operationId, nextId));
        }
    },
    120_000,
);
