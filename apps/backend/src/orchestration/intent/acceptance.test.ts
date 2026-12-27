import { expect, it } from "vite-plus/test";
import { InMemorySandboxProvider } from "../../infrastructure/sandbox/sandbox-provider.js";
import {
    BASE_ACCEPTANCE_SOURCE,
    runBehaviorAcceptance,
    validateCustomAcceptanceScript,
} from "./acceptance.js";
import { executeToolCall } from "../tool-executor.js";
import { buildToolSchemas } from "../tool-schemas.js";
import { deriveCriterionOutcomes } from "../verification-recorder.js";

async function setup(exitCode: number) {
    const provider = new InMemorySandboxProvider({
        execHandler: async (_instance, command) => {
            const isStageWrite = command[2]?.startsWith("printf");
            const code = isStageWrite ? 0 : exitCode;
            return {
                exitCode: code,
                stdout: "",
                stderr: code ? "AssertionError: preserved behavior failed" : "ok",
                durationMs: 5,
            };
        },
    });
    const sandbox = await provider.provision({ name: "t", image: "memory", kind: "build" });
    return { provider, sandboxId: sandbox.id };
}

it("validates custom acceptance scripts for real assertions and safe boundaries", () => {
    expect(
        validateCustomAcceptanceScript(
            'import assert from "node:assert/strict"; const r = await fetch(process.env.AB_VERIFY_BASE_URL + "/api"); assert.deepStrictEqual({ok: r.ok}, {ok: true});',
        ),
    ).toBeUndefined();
    expect(
        validateCustomAcceptanceScript('process.exit(0); fetch("/x"); assert.ok(1);'),
    ).toBeTruthy();
    expect(
        validateCustomAcceptanceScript('fetch("https://evil.example.com"); assert.ok(1);'),
    ).toBeTruthy();
});

it("runs deterministic sandbox checks without any model call and passes on healthy exit", async () => {
    const { provider, sandboxId } = await setup(0);
    const result = await runBehaviorAcceptance({
        provider,
        sandboxId,
        workspaceRoot: "/workspace",
    });
    expect(result.ok).toBe(true);
});

it("fails when custom or base acceptance assertions fail inside sandbox", async () => {
    const { provider, sandboxId } = await setup(1);
    const result = await runBehaviorAcceptance({
        provider,
        sandboxId,
        workspaceRoot: "/workspace",
        customScript:
            'import assert from "node:assert/strict"; const r = await fetch(process.env.AB_VERIFY_BASE_URL); assert.equal(r.status, 200);',
    });
    expect(result.ok).toBe(false);
    expect(result.errorSummary).toContain("Acceptance verification failed");
});

it("rejects comment-only pseudo scripts and exit/alias bypasses", () => {
    expect(
        validateCustomAcceptanceScript(
            "// fetch(\n// assert\nexport const noop = 12345678901234567890;",
        ),
    ).toBeTruthy();
    expect(
        validateCustomAcceptanceScript(
            'import { exit } from "node:process"; exit(0); const s = "fetch( assert";',
        ),
    ).toBeTruthy();
    expect(
        validateCustomAcceptanceScript(
            'process["exit"](0); const s = "fetch( assert"; export const x = 12345;',
        ),
    ).toBeTruthy();
    expect(
        validateCustomAcceptanceScript(
            'const { exit: quit } = process; quit(0); import assert from "node:assert/strict"; await fetch("http://127.0.0.1:3000"); assert.ok(true);',
        ),
    ).toBeTruthy();
    expect(
        validateCustomAcceptanceScript(
            'const stop = process.exit; stop(0); import assert from "node:assert/strict"; await fetch("http://127.0.0.1:3000"); assert.ok(true);',
        ),
    ).toBeTruthy();
});

it("rejects same-name methods on unrelated objects and supports standard assert methods", () => {
    expect(
        validateCustomAcceptanceScript(
            "const box = { fetch() {}, deepStrictEqual() {} }; box.fetch(); box.deepStrictEqual(1, 1);",
        ),
    ).toBeTruthy();
    for (const method of ["deepStrictEqual", "rejects", "doesNotReject", "notDeepStrictEqual"]) {
        expect(
            validateCustomAcceptanceScript(
                `import * as assert from "node:assert/strict"; await fetch("http://127.0.0.1:3000"); await assert.${method}(Promise.resolve());`,
            ),
        ).toBeUndefined();
    }
});

it("bounds acceptanceScript in tool schema and execution without truncation", async () => {
    const schema = buildToolSchemas("build", "engineer").find(
        (tool) => tool.name === "finish_build",
    );
    expect(JSON.stringify(schema)).toContain("30000");
    const oversized = "a".repeat(30_001);
    const result = await executeToolCall({} as never, {
        id: "oversized",
        name: "finish_build",
        arguments: { summary: "x", acceptanceScript: oversized },
    });
    expect(result.ok).toBe(false);
    expect(result.finished).toBeUndefined();
});

it("classifies migration, server health and business assertion failures accurately", async () => {
    const customScript = [
        'import assert from "node:assert/strict";',
        "const response = await fetch(process.env.AB_VERIFY_BASE_URL + '/api/ping');",
        "assert.equal(response.status, 200);",
    ].join("\n");
    const businessProvider = new InMemorySandboxProvider({
        execHandler: async (_instance, command) => ({
            exitCode: command[0] === "rm" || command[2]?.startsWith("printf") ? 0 : 1,
            stdout: "",
            stderr: "AssertionError: expected 200",
            durationMs: 1,
        }),
    });
    const businessSandbox = await businessProvider.provision({
        name: "biz",
        image: "memory",
        kind: "build",
    });
    const business = await runBehaviorAcceptance({
        provider: businessProvider,
        sandboxId: businessSandbox.id,
        workspaceRoot: "/workspace",
        customScript,
    });
    expect(business.failedStage).toBe("health");
    expect(business.healthOk).toBe(true);
    expect(business.errorSummary).toContain("Business acceptance assertion failed");
    const outcomes = deriveCriterionOutcomes(business, "fallback");
    expect(outcomes.map((item) => item.outcome)).toEqual(["passed", "not_executed", "failed"]);

    const migrationProvider = new InMemorySandboxProvider({
        execHandler: async (_instance, command) => ({
            exitCode: command[0] === "rm" || command[2]?.startsWith("printf") ? 0 : 21,
            stdout: "",
            stderr: "SQL migration failed",
            durationMs: 1,
        }),
    });
    const migrationSandbox = await migrationProvider.provision({
        name: "mig",
        image: "memory",
        kind: "build",
    });
    const migration = await runBehaviorAcceptance({
        provider: migrationProvider,
        sandboxId: migrationSandbox.id,
        workspaceRoot: "/workspace",
    });
    expect(migration.failedStage).toBe("migration");
    expect(migration.healthOk).toBe(false);
});

it("stages migration with the same SQLite env and cleans custom script before each run", async () => {
    const { provider, sandboxId } = await setup(0);
    await runBehaviorAcceptance({ provider, sandboxId, workspaceRoot: "/workspace" });
    const command = provider.execHistory.at(-1)?.command.join(" ") ?? "";
    expect(command).toContain(
        "APP_DATA_DIR=/tmp/accept-data DATABASE_URL=file:/tmp/accept-data/app.db",
    );
    expect(command).toContain("src/database/migrations/meta/_journal.json");
    expect(command).toContain("drizzle-kit migrate");
    expect(
        provider.execHistory.some(
            (entry) => entry.command.join(" ") === "rm -f /tmp/ab-custom-acceptance.mjs",
        ),
    ).toBe(true);
    expect(BASE_ACCEPTANCE_SOURCE).toContain("target.origin, baseUrl.origin");
    expect(BASE_ACCEPTANCE_SOURCE).toContain("content-type");
});
