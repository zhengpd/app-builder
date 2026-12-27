import { describe, expect, it } from "vite-plus/test";
import type { SandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { runBuildAndVerify } from "./build-verifier.js";
import { headTailSummary, summarizeModelErrorLogs } from "./failure-log-summary.js";
import { deriveCriterionOutcomes } from "./verification-recorder.js";

const ERROR_LINE =
    "✘ [ERROR] src/web/App.tsx:12:8: No matching export in src/server/routes/index.ts";

function fakeBuildLogs(errorLine = ERROR_LINE): string {
    const stackTail = `failureErrorWithLog (${"at /opt/ab-template/node_modules/esbuild/lib/main.js:1467:15\n".repeat(160)})`;
    return [errorLine, stackTail].join("\n");
}

describe("failure log summaries and failedStage classification", () => {
    it("preserves head ERROR lines over esbuild stack tails within bounded head+tail sizes", () => {
        const logs = fakeBuildLogs();
        const modelSummary = summarizeModelErrorLogs(logs, "fallback");
        expect(modelSummary).toContain("No matching export");
        expect(modelSummary).toContain("...[truncated]...");
        expect(modelSummary.length).toBeLessThanOrEqual(4_500 + 1_000 + 30);

        const detail = deriveCriterionOutcomes(
            {
                ok: false,
                buildLogs: logs,
                healthOk: false,
                failedStage: "build",
                errorSummary: modelSummary,
            },
            "fallback",
        );
        expect(detail.map((d) => d.outcome)).toEqual(["failed", "not_executed", "not_executed"]);
        expect(detail[0]?.summary).toContain("No matching export");
        expect(detail[0]!.summary.length).toBeLessThanOrEqual(700 + 100 + 30);
        expect(detail[1]?.summary).toContain("Skipped after build failure");
        expect(headTailSummary("", 10, 10, "fallback")).toBe("fallback");
    });

    it("classifies migration and health failures from failedStage rather than stack text", () => {
        const migration = deriveCriterionOutcomes(
            {
                ok: false,
                buildLogs: "vite ok",
                healthOk: false,
                failedStage: "migration",
                errorSummary: "SQL error",
            },
            "fallback",
        );
        expect(migration.map((d) => d.outcome)).toEqual(["passed", "failed", "not_executed"]);

        const health = deriveCriterionOutcomes(
            {
                ok: false,
                buildLogs: "vite ok",
                healthOk: false,
                failedStage: "health",
                migrationChecked: true,
                migrationCompatible: true,
                errorSummary: "no matching strings here",
            },
            "fallback",
        );
        expect(health.map((d) => d.outcome)).toEqual(["passed", "passed", "failed"]);

        const businessAcceptance = deriveCriterionOutcomes(
            {
                ok: false,
                buildLogs: "vite ok",
                healthOk: true,
                failedStage: "health",
                migrationChecked: true,
                migrationCompatible: true,
                errorSummary: "Business acceptance assertion failed: expected true",
            },
            "fallback",
        );
        expect(businessAcceptance.map((d) => d.outcome)).toEqual(["passed", "passed", "failed"]);
        expect(businessAcceptance[2]?.summary).toContain("Business acceptance");
    });

    it("sets failedStage on runBuildAndVerify build and health failure branches", async () => {
        const fakeProvider = (buildFails: boolean) =>
            ({
                listFiles: async () => [],
                exec: async (_id: string, cmd: string[]) =>
                    cmd[0] === "npm" || cmd.includes("vite")
                        ? {
                              exitCode: buildFails ? 1 : 0,
                              stdout: buildFails ? fakeBuildLogs() : "ok",
                              stderr: "",
                          }
                        : { exitCode: 1, stdout: "", stderr: "health check failed" },
            }) as unknown as SandboxProvider;

        const buildRes = await runBuildAndVerify(fakeProvider(true), "sbx", "/workspace");
        expect(buildRes.failedStage).toBe("build");
        expect(buildRes.errorSummary).toContain("No matching export");

        const healthRes = await runBuildAndVerify(fakeProvider(false), "sbx", "/workspace");
        expect(healthRes.failedStage).toBe("health");
        expect(healthRes.errorSummary).toContain("health check failed");
    });
});
