import { describe, expect, it } from "vite-plus/test";
import {
    MockModelProviderAdapter,
    ModelGateway,
    type ModelEndpointConfig,
    type ModelProfile,
} from "../agents/model-gateway.js";
import { InMemorySandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import {
    collectSandboxFiles,
    prepareSandboxWorkspace,
    runBuildAndVerify,
} from "./build-verifier.js";
import {
    DEFAULT_LOCKED_PATHS,
    buildToolSchemas,
    executeToolCall,
    type ToolExecutionContext,
} from "./tool-executor.js";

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
