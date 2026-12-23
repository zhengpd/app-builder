import { describe, expect, it } from "vite-plus/test";
import {
    MockModelProviderAdapter,
    ModelGateway,
    type ModelEndpointConfig,
    type ModelProfile,
    type UnifiedMessage,
} from "../agents/model-gateway.js";
import { evaluateMergeApprovalGate } from "../domains/delivery/delivery-gate-service.js";
import { InMemorySandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import {
    collectSandboxFiles,
    prepareSandboxWorkspace,
    runBuildAndVerify,
} from "./build-verifier.js";
import {
    appendDynamicTailHints,
    buildWorkspaceResumeMessages,
    detectNeededSkills,
    shouldCompactLoopContext,
} from "./context-assembly.js";
import {
    dropUnpairedToolParts,
    selectCompactionInput,
    type ContextEpochState,
} from "./context-epoch.js";
import {
    boundedToolOutput,
    DEFAULT_LOCKED_PATHS,
    buildToolSchemas,
    executeToolCall,
    redactSensitiveToolText,
    type ToolExecutionContext,
} from "./tool-executor.js";
import { shouldRunArchitect, shouldRunDesigner } from "./role-orchestrator.js";
import { sanitizeToolArgs } from "./tool-persistence.js";
import { classifyOperationError } from "./orchestration-helpers.js";
import { enrichRepairFailureWithFirstVerify } from "./operation-runner.js";

import { repairFailureSignature } from "./verification-recorder.js";

it("keeps repair signatures stable across timings while distinguishing failed files and stages", () => {
    const failed = { ok: false, buildLogs: "", healthOk: false, failedStage: "build" } as const;
    const summary = "Build failed in 118ms\nsrc/App.tsx:13:55: Expected semicolon";
    const signature = repairFailureSignature({ ...failed, errorSummary: summary });
    expect(
        repairFailureSignature({ ...failed, errorSummary: summary.replace("118ms", "721ms") }),
    ).toBe(signature);
    const detail = "src/Main.tsx:7:4: Cannot find name";
    expect(repairFailureSignature({ ...failed, errorSummary: `${summary}\n${detail}` })).toBe(
        repairFailureSignature({
            ...failed,
            errorSummary: `${detail}\n2026-12-23T04:00:00Z /workspace/src/App.tsx:13:55: Expected semicolon`,
        }),
    );
    expect(
        repairFailureSignature({ ...failed, errorSummary: summary.replace("App.tsx", "Main.tsx") }),
    ).not.toBe(signature);
    expect(
        repairFailureSignature({ ...failed, errorSummary: summary, failedStage: "health" }),
    ).not.toBe(signature);
});

function createTestToolContext(
    provider: InMemorySandboxProvider,
    sandboxId: string,
    mode: "plan" | "build" = "build",
): ToolExecutionContext {
    return {
        sandboxProvider: provider,
        sandboxId,
        workspaceRoot: "/workspace",
        lockedPaths: DEFAULT_LOCKED_PATHS,
        mode,
        role: mode === "plan" ? "product_manager" : "engineer",
    };
}

describe("tool-executor", () => {
    it("recursively redacts sensitive tool arguments before persistence", () => {
        const sanitized = sanitizeToolArgs({
            command: "echo token=secret-value",
            nested: { password: "secret-value", safe: "keep" },
            list: [{ api_key: "secret-value" }],
        });
        const serialized = JSON.stringify(sanitized);
        expect(serialized).not.toContain("secret-value");
        expect(serialized).toContain("keep");
        expect(sanitizeToolArgs({ path: "src/token-store.ts" }).path).toBe("src/token-store.ts");
    });

    it("redacts credential assignments in JSON, URL queries, and CLI flags", () => {
        for (const secret of [
            '{"token":"secret-json"}',
            "https://example.test?api_key=secret-url&safe=1",
            "curl --password=secret-cli https://example.test",
            "Authorization: Bearer secret-bearer",
            "Authorization: Basic c2VjcmV0LWJhc2lj",
            "OPENAI_API_KEY=secret-prefixed",
            "GITHUB_TOKEN=secret-github",
            "access_token=secret-access",
            "client_secret=secret-client",
            "Cookie: session=secret-cookie",
            '{"content":"password=secret-nested"}',
        ]) {
            expect(redactSensitiveToolText(secret)).not.toMatch(/secret-/);
        }
        expect(redactSensitiveToolText("Authorization: Basic c2VjcmV0LWJhc2lj")).not.toContain(
            "c2VjcmV0LWJhc2lj",
        );
        expect(redactSensitiveToolText("src/token-store.ts")).toBe("src/token-store.ts");
        const redactedJson = redactSensitiveToolText(
            '{"token":"secret-json","safe":"keep","nested":{"password":"secret-nested"}}',
        );
        expect(JSON.parse(redactedJson)).toEqual({
            token: "[redacted]",
            safe: "keep",
            nested: { password: "[redacted]" },
        });
    });

    it("bounds model tool output verbatim while keeping redaction for DB/UI previews", () => {
        const output = `api_key=sk-test ${"x".repeat(20_000)}`;
        const bounded = boundedToolOutput(output, "tool-results/123/abc");
        expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(16 * 1024);
        expect(bounded).toContain("tool-results/123/abc");
        expect(boundedToolOutput("export type P = { password: string; secret?: string }\n")).toBe(
            "export type P = { password: string; secret?: string }\n",
        );
        expect(boundedToolOutput("password: string;")).toBe("password: string;");
        expect(redactSensitiveToolText(output)).not.toContain("sk-test");
        expect(redactSensitiveToolText("password: string;")).toContain("[redacted]");
    });

    it("builds effective tool schemas per mode and role", () => {
        const planTools = buildToolSchemas("plan", "product_manager").map((t) => t.name);
        expect(planTools).toContain("repo_list_files");
        expect(planTools).toContain("repo_read_file");
        expect(planTools).toContain("finish_plan");
        expect(planTools).not.toContain("fs_write_file");

        const buildTools = buildToolSchemas("build", "engineer").map((t) => t.name);
        expect(buildTools).toContain("fs_write_file");
        expect(buildTools).toContain("fs_patch_file");
        expect(buildTools).toContain("sandbox_exec");
        expect(buildTools).toContain("finish_build");
    });

    it("rejects modifying or deleting locked template files", async () => {
        const provider = new InMemorySandboxProvider();
        const sbx = await provider.provision({ name: "t-lock", kind: "build", image: "node:22" });
        const ctx = createTestToolContext(provider, sbx.id);

        const writeRes = await executeToolCall(ctx, {
            name: "fs_write_file",
            arguments: { path: "vite.config.ts", content: "hacked" },
        });
        expect(writeRes.ok).toBe(false);
        expect(writeRes.output).toContain("platform-locked");

        const patchRes = await executeToolCall(ctx, {
            name: "fs_patch_file",
            arguments: { path: "src/server/auth/core.ts", target: "a", replacement: "b" },
        });
        expect(patchRes.ok).toBe(false);
        expect(patchRes.output).toContain("platform-locked");

        const delRes = await executeToolCall(ctx, {
            name: "fs_delete_file",
            arguments: { path: "tsconfig.json" },
        });
        expect(delRes.ok).toBe(false);
        expect(delRes.output).toContain("platform-locked");
    });

    it("rejects path traversal and absolute paths", async () => {
        const provider = new InMemorySandboxProvider();
        const sbx = await provider.provision({ name: "t-trav", kind: "build", image: "node:22" });
        const ctx = createTestToolContext(provider, sbx.id);

        const traversal = await executeToolCall(ctx, {
            name: "fs_write_file",
            arguments: { path: "../../etc/passwd", content: "nope" },
        });
        expect(traversal.ok).toBe(false);
        expect(traversal.output).toContain("traversal");

        const abs = await executeToolCall(ctx, {
            name: "repo_read_file",
            arguments: { path: "/etc/passwd" },
        });
        expect(abs.ok).toBe(false);
        expect(abs.output).toContain("Absolute paths");
    });

    it("supports fs_write_file, fs_patch_file, and repo_read_file happy paths", async () => {
        const provider = new InMemorySandboxProvider();
        const sbx = await provider.provision({ name: "t-happy", kind: "build", image: "node:22" });
        const ctx = createTestToolContext(provider, sbx.id);

        const writeRes = await executeToolCall(ctx, {
            name: "fs_write_file",
            arguments: { path: "src/web/App.tsx", content: "export const title = 'Hello';\n" },
        });
        expect(writeRes.ok).toBe(true);

        const patchRes = await executeToolCall(ctx, {
            name: "fs_patch_file",
            arguments: {
                path: "src/web/App.tsx",
                target: "'Hello'",
                replacement: "'Updated'",
            },
        });
        expect(patchRes.ok).toBe(true);

        const readRes = await executeToolCall(ctx, {
            name: "repo_read_file",
            arguments: { path: "src/web/App.tsx" },
        });
        expect(readRes.ok).toBe(true);
        expect(readRes.output).toContain("'Updated'");
    });

    it("enforces command whitelist on sandbox_exec and integrates with MockModelProviderAdapter", async () => {
        const provider = new InMemorySandboxProvider();
        const sbx = await provider.provision({ name: "t-exec", kind: "build", image: "node:22" });
        const ctx = createTestToolContext(provider, sbx.id);

        const rejected = await executeToolCall(ctx, {
            name: "sandbox_exec",
            arguments: { command: "rm -rf /" },
        });
        expect(rejected.ok).toBe(false);
        expect(rejected.output).toContain("not in the allowed command whitelist");
        expect(rejected.output).toContain("npm run typecheck");
        expect(rejected.output).toContain("pnpm build");

        for (const bad of ["ls && npm run build", "cat package.json | sh", "node -e 1; ls"]) {
            const metacharRes = await executeToolCall(ctx, {
                name: "sandbox_exec",
                arguments: { command: bad },
            });
            expect(metacharRes.ok).toBe(false);
            expect(metacharRes.output).toContain("Allowed prefixes:");
        }

        const allowed = await executeToolCall(ctx, {
            name: "sandbox_exec",
            arguments: { command: "npm run typecheck" },
        });
        expect(allowed.ok).toBe(true);

        const endpoint: ModelEndpointConfig = {
            id: "mock",
            provider: "mock",
            protocol: "openai_compatible",
            baseUrl: "http://mock.local",
            apiKeyEnv: "MOCK_KEY",
            modelName: "mock-1",
            supportsVision: false,
            supportsToolCalling: true,
            supportsStreaming: true,
            supportsStructuredJson: true,
            contextWindowTokens: 32_000,
            maxOutputTokens: 4_096,
            pricingPerMillion: {
                inputPerMillionUsd: 0,
                cacheReadPerMillionUsd: 0,
                outputPerMillionUsd: 0,
                currency: "USD",
            },
        };
        const profile: ModelProfile = {
            id: "test",
            routing: {
                planning: "mock",
                coding: "mock",
                designVision: "mock",
                verification: "mock",
                summarization: "mock",
                impactAnalysis: "mock",
            },
            endpoints: { mock: endpoint },
        };
        const adapter = new MockModelProviderAdapter(() => [
            {
                type: "tool_call_delta",
                index: 0,
                id: "call-1",
                name: "finish_build",
                argumentsDelta: JSON.stringify({ summary: "All done" }),
            },
            { type: "done", finishReason: "tool_calls" },
        ]);
        const gateway = new ModelGateway(profile, adapter);
        const completion = await gateway.complete({
            purpose: "coding",
            messages: [{ role: "user", content: [{ type: "text", text: "Build app" }] }],
            tools: buildToolSchemas("build", "engineer"),
        });
        const toolRes = await executeToolCall(ctx, completion.toolCalls[0]!);
        expect(toolRes.ok).toBe(true);
        expect(toolRes.finished).toEqual({ kind: "build", summary: "All done" });
    });
});

describe("build-verifier", () => {
    it("prepares workspace, runs build + health check, and collects non-excluded files", async () => {
        const provider = new InMemorySandboxProvider({
            execHandler: (_inst, cmd) => {
                if (cmd[0] === "npm" && cmd[1] === "run" && cmd[2] === "build") {
                    return { exitCode: 0, stdout: "vite build ok", stderr: "", durationMs: 5 };
                }
                return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 2 };
            },
        });
        const sbx = await provider.provision({ name: "bv-ok", kind: "build", image: "node:22" });

        await prepareSandboxWorkspace(provider, sbx.id, [
            { path: "src/web/App.tsx", content: "export const App = () => null;" },
            { path: "dist/bundle.js", content: "compiled" },
            { path: "node_modules/pkg/index.js", content: "dep" },
        ]);

        const verify = await runBuildAndVerify(provider, sbx.id);
        expect(verify.ok).toBe(true);
        expect(verify.healthOk).toBe(true);
        expect(verify.buildLogs).toContain("vite build ok");

        const collected = await collectSandboxFiles(provider, sbx.id);
        expect(collected.map((f) => f.path)).toEqual(["src/web/App.tsx"]);
    });

    it("classifies preview injection failures only when the control build passes", async () => {
        const instrumentationModes: string[] = [];
        const provider = new InMemorySandboxProvider({
            execHandler: (_instance, _command, options) => {
                const mode = options?.env?.AB_PREVIEW_INSTRUMENT ?? "";
                instrumentationModes.push(mode);
                return {
                    exitCode: mode === "0" ? 0 : 1,
                    stdout: "",
                    stderr: mode === "1" ? 'Expected ";" but found "data-ab-source"' : "",
                    durationMs: 3,
                };
            },
        });
        const sandbox = await provider.provision({
            name: "injection",
            kind: "build",
            image: "node:22",
        });
        const result = await runBuildAndVerify(provider, sandbox.id);
        expect(instrumentationModes).toEqual(["1", "0"]);
        expect(result).toMatchObject({
            ok: false,
            failedStage: "build",
            platformFailure: "preview_instrumentation",
        });
        expect(result.errorSummary).toContain("control build passed");
        expect(result.controlBuild).toMatchObject({ exitCode: 0, durationMs: 3 });
        expect(typeof result.controlBuild?.summary).toBe("string");
    });

    it("treats a failed control build as application source failure and keeps control evidence", async () => {
        const provider = new InMemorySandboxProvider({
            execHandler: () => ({
                exitCode: 1,
                stdout: "",
                stderr: 'Expected ";" but found "data-ab-source"',
                durationMs: 7,
            }),
        });
        const sandbox = await provider.provision({
            name: "both-fail",
            kind: "build",
            image: "node:22",
        });
        const result = await runBuildAndVerify(provider, sandbox.id);
        expect(result.platformFailure).toBeUndefined();
        expect(result.controlBuild).toMatchObject({ exitCode: 1, durationMs: 7 });
        expect(result.errorSummary).toContain("Control build also failed");
    });

    it("reports build failures with errorSummary", async () => {
        const provider = new InMemorySandboxProvider({
            execHandler: (_inst, cmd) => {
                if (cmd[0] === "npm" && cmd[2] === "build") {
                    return { exitCode: 1, stdout: "", stderr: "TS2322: Type error", durationMs: 3 };
                }
                return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
            },
        });
        const sbx = await provider.provision({ name: "bv-fail", kind: "build", image: "node:22" });

        const verify = await runBuildAndVerify(provider, sbx.id);
        expect(verify.ok).toBe(false);
        expect(verify.healthOk).toBe(false);
        expect(verify.errorSummary).toContain("TS2322");
    });
});

describe("orchestration closure helpers", () => {
    it("exposes and executes request_clarification in both plan and build modes", async () => {
        expect(buildToolSchemas("plan", "product_manager").map((t) => t.name)).toContain(
            "request_clarification",
        );
        expect(buildToolSchemas("build", "engineer").map((t) => t.name)).toContain(
            "request_clarification",
        );

        const provider = new InMemorySandboxProvider();
        const sbx = await provider.provision({
            name: "t-clarify",
            kind: "build",
            image: "node:22",
        });
        const ctx = createTestToolContext(provider, sbx.id, "build");
        const res = await executeToolCall(ctx, {
            name: "request_clarification",
            arguments: {
                question: "Should this app require login?",
                options: ["Public showcase", "Authenticated workspace"],
                reason: "Auth changes schema and routes.",
            },
        });
        expect(res.ok).toBe(true);
        expect(res.finished).toEqual({
            kind: "clarification",
            summary: "Should this app require login?",
            interactionId: undefined,
            options: ["Public showcase", "Authenticated workspace"],
            reason: "Auth changes schema and routes.",
        });
    });

    it("detects on-demand skills from user prompt and visual edit flag", () => {
        const skills = detectNeededSkills(
            "Build a dashboard with user login, SQLite migration, avatar upload, and Stripe webhook",
            true,
        );
        expect(skills).toEqual([
            "auth-and-permissions",
            "controlled-uploads",
            "drizzle-sqlite-compat",
            "external-api-degrade",
            "visual-edit-precision",
        ]);
        expect(detectNeededSkills("Simple static landing page", false)).toEqual([]);
    });

    it("leaves loop history untouched below the 85% compaction threshold", () => {
        expect(shouldCompactLoopContext({ estimatedTokens: 7_500, effectiveBudget: 10_000 })).toBe(
            false,
        );
        expect(shouldCompactLoopContext({ estimatedTokens: 8_499, effectiveBudget: 10_000 })).toBe(
            false,
        );
        expect(shouldCompactLoopContext({ estimatedTokens: 8_500, effectiveBudget: 10_000 })).toBe(
            true,
        );
        expect(
            shouldCompactLoopContext({ estimatedTokens: 100, effectiveBudget: 10_000 }, true),
        ).toBe(true);
    });

    it("appends dynamic hints as a tail message without changing the system prefix", () => {
        const base: UnifiedMessage[] = [
            { role: "system", content: [{ type: "text", text: "Stable system prompt" }] },
            { role: "user", content: [{ type: "text", text: "Build app" }] },
        ];
        const withHintA = appendDynamicTailHints(base, ["[User Clarification Answer] A: blue"]);
        const withHintB = appendDynamicTailHints(base, ["[Plan Approved by User]"]);
        expect(withHintA[0]).toEqual(withHintB[0]);
        expect(withHintA[0]).toEqual(base[0]);
        expect(withHintA.at(-1)).toMatchObject({
            role: "user",
            content: [{ type: "text", text: "[User Clarification Answer] A: blue" }],
        });
        expect(appendDynamicTailHints(base, [])).toEqual(base);
    });

    it("replaces rather than duplicates history on workspace resume and keeps dynamic tail last", () => {
        const result = buildWorkspaceResumeMessages({
            systemMessages: [{ role: "system", content: [{ type: "text", text: "SYS" }] }],
            baseNonSystem: [
                { role: "user", content: [{ type: "text", text: "OLD_COMPACTED_USER_PROMPT" }] },
            ],
            recovered: [
                { role: "user", content: [{ type: "text", text: "RECOVERED_GOAL" }] },
                { role: "assistant", content: [{ type: "text", text: "Progress" }] },
                {
                    role: "user",
                    preserveInContext: true,
                    content: [
                        {
                            type: "text",
                            text: "[User Clarification Answer] Q: x -> A: line1\nline2",
                        },
                    ],
                },
            ],
            notes: ["note one"],
            dynamicTailHints: ["[User Clarification Answer] Q: x -> A: fresh"],
            supplementalMessages: [
                { role: "user", content: [{ type: "text", text: "[Designer Brief] brief" }] },
            ],
            mergedSteerTexts: ["MERGED_UNJOURNALED_STEER"],
        });
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain("OLD_COMPACTED_USER_PROMPT");
        expect(serialized).not.toContain("line2");
        expect(serialized.match(/RECOVERED_GOAL/g)).toHaveLength(1);
        expect(serialized.match(/MERGED_UNJOURNALED_STEER/g)).toHaveLength(1);
        expect(serialized).toContain("[Designer Brief] brief");
        expect(serialized).toContain("note one");
        expect(result.at(-1)?.content[0]).toMatchObject({
            type: "text",
            text: "[User Clarification Answer] Q: x -> A: fresh",
        });
        expect(result[0]?.role).toBe("system");
    });

    it("redacts secret assignments idempotently", () => {
        const once = redactSensitiveToolText("token=secret123 password: abcdef");
        expect(once).not.toContain("secret123");
        expect(redactSensitiveToolText(once)).toBe(once);
        const bracket = redactSensitiveToolText('password: [s3cr3t] token=["abc"]');
        expect(bracket).not.toContain("s3cr3t");
        expect(bracket).not.toContain("abc");
        expect(redactSensitiveToolText(bracket)).toBe(bracket);
    });

    it("keeps complete tool batches on one side of compaction selection", () => {
        const state: ContextEpochState = {
            id: 1n,
            number: 1,
            sequence: 0,
            notes: [],
            unresolvedIssues: [],
            facts: {
                originalGoal: "Build app",
                approvedScope: [],
                modifiedFiles: [],
                completedSideEffects: [],
                referencedArtifactIds: [],
            },
            journaled: new Map(),
        };
        const callIds = ["a", "b"];
        const messages: UnifiedMessage[] = [
            { role: "system", content: [{ type: "text", text: "System" }] },
            { role: "user", preserveInContext: true, content: [{ type: "text", text: "Goal" }] },
            {
                role: "assistant",
                content: callIds.map((callId) => ({
                    type: "tool_call" as const,
                    callId,
                    name: "repo_read_file",
                    argumentsJson: '{"path":"src/app.ts"}',
                })),
            },
            {
                role: "tool",
                content: callIds.map((callId) => ({
                    type: "tool_result" as const,
                    callId,
                    name: "repo_read_file",
                    content: "content",
                })),
            },
            { role: "assistant", content: [{ type: "text", text: "Turn two" }] },
            { role: "assistant", content: [{ type: "text", text: "Turn three" }] },
        ];
        const draft = selectCompactionInput(state, messages)!;
        for (const partition of [draft.removed, draft.retained]) {
            const parts = partition.flatMap((message) => message.content);
            expect(parts.filter((part) => part.type === "tool_call").map((p) => p.callId)).toEqual(
                partition === draft.removed ? callIds : [],
            );
            expect(
                parts.filter((part) => part.type === "tool_result").map((p) => p.callId),
            ).toEqual(partition === draft.removed ? callIds : []);
        }
    });

    it("compresses a request with only one assistant turn instead of returning no progress", () => {
        const state: ContextEpochState = {
            id: 1n,
            number: 1,
            sequence: 0,
            notes: [],
            unresolvedIssues: [],
            facts: {
                originalGoal: "Build app",
                approvedScope: [],
                modifiedFiles: [],
                completedSideEffects: [],
                referencedArtifactIds: [],
            },
            journaled: new Map(),
        };
        const messages: UnifiedMessage[] = [
            { role: "system", content: [{ type: "text", text: "System" }] },
            {
                role: "user",
                preserveInContext: true,
                content: [{ type: "text", text: "Build app" }],
            },
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_call",
                        callId: "read-1",
                        name: "repo_read_file",
                        argumentsJson: JSON.stringify({ path: "src/app.ts" }),
                    },
                ],
            },
            {
                role: "tool",
                content: [
                    {
                        type: "tool_result",
                        callId: "read-1",
                        name: "repo_read_file",
                        content: "large result",
                    },
                ],
            },
        ];
        const draft = selectCompactionInput(state, messages);
        expect(draft).not.toBeNull();
        expect(draft?.removed).toHaveLength(2);
        expect(draft?.retained).toHaveLength(0);
    });

    it("drops unpaired recovered tool calls and results", () => {
        const messages: UnifiedMessage[] = [
            { role: "user", content: [{ type: "text", text: "continue" }] },
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_call",
                        callId: "paired",
                        name: "repo_read_file",
                        argumentsJson: "{}",
                    },
                    {
                        type: "tool_call",
                        callId: "orphan",
                        name: "repo_read_file",
                        argumentsJson: "{}",
                    },
                ],
            },
            {
                role: "tool",
                content: [
                    {
                        type: "tool_result",
                        callId: "paired",
                        name: "repo_read_file",
                        content: "ok",
                    },
                    {
                        type: "tool_result",
                        callId: "missing",
                        name: "repo_read_file",
                        content: "x",
                    },
                ],
            },
        ];
        const repaired = dropUnpairedToolParts(messages);
        const parts = repaired.flatMap((message) => message.content);
        expect(parts.filter((part) => part.type === "tool_call")).toHaveLength(1);
        expect(parts.filter((part) => part.type === "tool_result")).toHaveLength(1);
        expect(parts.some((part) => part.type === "text")).toBe(true);
    });

    it("preserves complete tool batches when cleaning recovered history", () => {
        const calls = ["a", "b"];
        const messages: UnifiedMessage[] = [
            { role: "system", content: [{ type: "text", text: "System" }] },
            {
                role: "assistant",
                content: calls.map((callId) => ({
                    type: "tool_call" as const,
                    callId,
                    name: "repo_read_file",
                    argumentsJson: '{"path":"src/app.ts"}',
                })),
            },
            ...calls.map((callId) => ({
                role: "tool" as const,
                content: [
                    { type: "tool_result" as const, callId, name: "repo_read_file", content: "ok" },
                ],
            })),
        ];
        const cleaned = dropUnpairedToolParts(messages);
        expect(cleaned).toEqual(messages);
    });

    it("enforces delivery approval gate when active public share exists", () => {
        const publicGate = evaluateMergeApprovalGate({
            impactLevel: "low",
            hasActivePublicShare: true,
            hadPublicConfirmationGate: false,
        });
        expect(publicGate.requiresConfirmation).toBe(true);
        expect(publicGate.reason).toBe("public_share_confirmation_required");

        const privateGate = evaluateMergeApprovalGate({
            impactLevel: "low",
            hasActivePublicShare: false,
            hadPublicConfirmationGate: false,
        });
        expect(privateGate.requiresConfirmation).toBe(false);
    });

    it("routes multi-role architect and designer stages based on task complexity", () => {
        expect(shouldRunArchitect("修个按钮颜色", true)).toBe(false);
        expect(shouldRunArchitect("新增多角色审批权限和数据库迁移", true)).toBe(true);
        expect(shouldRunArchitect("帮我做一个个人任务看板，支持分类筛选和截止日期", false)).toBe(
            true,
        );

        expect(shouldRunDesigner("修复导出接口 500 错误", true, false)).toBe(false);
        expect(shouldRunDesigner("重新设计首页卡片配色和响应式布局", true, false)).toBe(true);
        expect(shouldRunDesigner("按参考图调整页面", true, true)).toBe(true);
        expect(shouldRunDesigner("简单问候网页", false, false)).toBe(true);
    });
});

describe("execution loop progress and diagnostics", () => {
    it("marks effectiveProgress only for real file content changes", async () => {
        const provider = new InMemorySandboxProvider();
        const sbx = await provider.provision({
            name: "t-progress",
            kind: "build",
            image: "node:22",
        });
        const ctx = createTestToolContext(provider, sbx.id);

        const firstWrite = await executeToolCall(ctx, {
            name: "fs_write_file",
            arguments: { path: "src/note.ts", content: "export const n = 1;\n" },
        });
        expect(firstWrite).toMatchObject({ ok: true, effectiveProgress: true });

        const sameWrite = await executeToolCall(ctx, {
            name: "fs_write_file",
            arguments: { path: "src/note.ts", content: "export const n = 1;\n" },
        });
        expect(sameWrite).toMatchObject({ ok: true, effectiveProgress: false });

        const noopPatch = await executeToolCall(ctx, {
            name: "fs_patch_file",
            arguments: { path: "src/note.ts", target: "n = 1", replacement: "n = 1" },
        });
        expect(noopPatch).toMatchObject({ ok: true, effectiveProgress: false });

        const realPatch = await executeToolCall(ctx, {
            name: "fs_patch_file",
            arguments: { path: "src/note.ts", target: "n = 1", replacement: "n = 2" },
        });
        expect(realPatch).toMatchObject({ ok: true, effectiveProgress: true });

        const delMissing = await executeToolCall(ctx, {
            name: "fs_delete_file",
            arguments: { path: "src/missing.ts" },
        });
        expect(delMissing).toMatchObject({ ok: true, effectiveProgress: false });

        const delExisting = await executeToolCall(ctx, {
            name: "fs_delete_file",
            arguments: { path: "src/note.ts" },
        });
        expect(delExisting).toMatchObject({ ok: true, effectiveProgress: true });
    });

    it("appends redacted first QA verification logs to loop failure detail without touching other errors", () => {
        const loopError = Object.assign(
            new Error("Tool 'sandbox_exec' repeated 4 times with identical arguments."),
            { errorCode: "LOOP_DETECTED" },
        );
        const enriched = enrichRepairFailureWithFirstVerify(
            loopError,
            `health check failed\napi_token=super-secret-value\n${"x".repeat(3000)}`,
        ) as Error;
        const detail = classifyOperationError(enriched).detail ?? "";
        expect(detail).toContain("First QA verification failure (summary):");
        expect(detail).toContain("health check failed");
        expect(detail).not.toContain("super-secret-value");
        expect(detail.length).toBeLessThanOrEqual(1000);

        const infraError = new Error("execution lease lost");
        expect(enrichRepairFailureWithFirstVerify(infraError, "first fail")).toBe(infraError);
        expect(infraError.message).toBe("execution lease lost");
    });
});
