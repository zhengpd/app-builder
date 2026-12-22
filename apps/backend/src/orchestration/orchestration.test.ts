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
import { detectNeededSkills, maybeCompactLoopMessages } from "./context-assembly.js";
import {
    DEFAULT_LOCKED_PATHS,
    buildToolSchemas,
    executeToolCall,
    type ToolExecutionContext,
} from "./tool-executor.js";
import { shouldRunArchitect, shouldRunDesigner } from "./role-orchestrator.js";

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

    it("compacts loop messages with Tier 1 prune and Tier 2 checkpoint", () => {
        const bigOutput = "x".repeat(4000);
        const msgs: UnifiedMessage[] = [
            { role: "system", content: [{ type: "text", text: "System prompt" }] },
            { role: "user", content: [{ type: "text", text: "Build app" }] },
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_call",
                        callId: "c1",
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
                        callId: "c1",
                        name: "repo_read_file",
                        content: bigOutput,
                    },
                ],
            },
            { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            { role: "assistant", content: [{ type: "text", text: "Ack 2" }] },
            { role: "user", content: [{ type: "text", text: "Turn 3" }] },
            { role: "assistant", content: [{ type: "text", text: "Ack 3" }] },
        ];
        // ~1020 tokens; contextWindow 8200 -> effectiveBudget ~1236 -> ~82% -> tier1_prune
        const tier1 = maybeCompactLoopMessages(msgs, 8200);
        expect(tier1.action).toBe("tier1_prune");
        const toolMsg = tier1.messages[3]!;
        expect(toolMsg.role).toBe("tool");
        expect(toolMsg.content[0]?.type).toBe("tool_result");
        if (toolMsg.content[0]?.type === "tool_result") {
            expect(toolMsg.content[0].callId).toBe("c1");
            expect(toolMsg.content[0].content).toContain("[pruned tool_result:");
        }

        // Smaller window triggers tier2_checkpoint preserving system + checkpoint + tail
        const state = { compactions: 0 };
        const tier2 = maybeCompactLoopMessages(msgs, 7800, state);
        expect(tier2.action).toBe("tier2_checkpoint");
        expect(state.compactions).toBe(1);
        expect(tier2.messages[0]?.role).toBe("system");
        expect(tier2.messages[1]?.content[0]?.type).toBe("text");
        if (tier2.messages[1]?.content[0]?.type === "text") {
            expect(tier2.messages[1].content[0].text).toContain("[Context Checkpoint]");
        }
        expect(tier2.messages.length).toBe(6);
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
