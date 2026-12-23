import { describe, expect, it } from "vite-plus/test";
import { AppError } from "../domains/errors.js";
import {
    canonicalToolArgsHash,
    isVerificationCommandText,
    CircuitBreakerTracker,
    DEFAULT_TOOL_REGISTRY,
    assertExecutionAuthority,
    detectCycle,
    reconcileUnknownToolCall,
    resolveEffectiveTools,
    selectNextReadyTasks,
    validateTaskGraph,
    type DagTaskNode,
} from "./runtime-engine.js";

describe("runtime-engine", () => {
    it("detects DAG cycles, validates graph, and selects ready tasks respecting concurrency", () => {
        const cyclic: DagTaskNode[] = [
            { id: "t1", role: "product_manager", status: "pending", dependsOn: ["t2"] },
            { id: "t2", role: "engineer", status: "blocked", dependsOn: ["t1"] },
        ];
        expect(detectCycle(cyclic).hasCycle).toBe(true);
        expect(() => validateTaskGraph(cyclic)).toThrowError(AppError);

        const validDag: DagTaskNode[] = [
            { id: "pm", role: "product_manager", status: "succeeded", dependsOn: [] },
            { id: "arch", role: "architect", status: "blocked", dependsOn: ["pm"] },
            { id: "design", role: "designer", status: "blocked", dependsOn: ["pm"] },
            { id: "eng", role: "engineer", status: "blocked", dependsOn: ["arch", "design"] },
        ];
        expect(() => validateTaskGraph(validDag)).not.toThrow();

        const readyAll = selectNextReadyTasks(validDag, 3);
        expect(readyAll.map((t) => t.id)).toEqual(["arch", "design"]);

        const readyLimited = selectNextReadyTasks(validDag, 1);
        expect(readyLimited.map((t) => t.id)).toEqual(["arch"]);
    });

    it("enforces execution lease generation and expiration authority", () => {
        const lease = {
            executionId: "exec_1",
            workerId: "worker_a",
            leaseGeneration: 3,
            leaseExpiresAtMs: 10_000,
            status: "running" as const,
        };

        expect(() =>
            assertExecutionAuthority(
                lease,
                { executionId: "exec_1", workerId: "worker_a", leaseGeneration: 3 },
                9_000,
            ),
        ).not.toThrow();

        expect(() =>
            assertExecutionAuthority(
                lease,
                { executionId: "exec_1", workerId: "worker_a", leaseGeneration: 2 },
                9_000,
            ),
        ).toThrowError(AppError);

        expect(() =>
            assertExecutionAuthority(
                lease,
                { executionId: "exec_1", workerId: "worker_a", leaseGeneration: 3 },
                10_500,
            ),
        ).toThrowError(AppError);
    });

    it("intersects tool permissions and never blindly replays stateful_external unknown tool calls", () => {
        const planEngineerTools = resolveEffectiveTools(DEFAULT_TOOL_REGISTRY, {
            mode: "plan",
            role: "engineer",
        });
        expect(planEngineerTools.some((t) => t.name === "fs_write_file")).toBe(false);
        expect(planEngineerTools.some((t) => t.name === "repo_read_file")).toBe(true);

        const readTool = DEFAULT_TOOL_REGISTRY.find((t) => t.name === "repo_read_file")!;
        const writeTool = DEFAULT_TOOL_REGISTRY.find((t) => t.name === "fs_write_file")!;
        const externalTool = DEFAULT_TOOL_REGISTRY.find((t) => t.name === "artifact_write")!;

        expect(
            reconcileUnknownToolCall(
                { toolCallId: "1", toolName: "repo_read_file", status: "unknown" },
                readTool,
            ),
        ).toMatchObject({ action: "safe_to_retry", canAutoReplay: true });

        expect(
            reconcileUnknownToolCall(
                { toolCallId: "2", toolName: "fs_write_file", status: "unknown" },
                writeTool,
            ),
        ).toMatchObject({ action: "inspect_workspace_before_retry", canAutoReplay: false });

        expect(
            reconcileUnknownToolCall(
                { toolCallId: "3", toolName: "artifact_write", status: "unknown" },
                externalTool,
            ),
        ).toMatchObject({ action: "require_reconciliation", canAutoReplay: false });
    });

    it("hashes canonical tool arguments independent of key order", () => {
        const left = { path: "a.ts", opts: { x: 1, y: 2 }, list: [1, 2] };
        const right = { list: [1, 2], opts: { y: 2, x: 1 }, path: "a.ts" };
        expect(canonicalToolArgsHash(left)).toBe(canonicalToolArgsHash(right));
        expect(canonicalToolArgsHash({ ...right, path: "b.ts" })).not.toBe(
            canonicalToolArgsHash(left),
        );
    });

    it("uses a consecutive write-retry window with warn at 3 and abort at 5 while ignoring reads", () => {
        const tracker = new CircuitBreakerTracker();
        const patch = () =>
            tracker.recordToolCall({
                toolName: "fs_patch_file",
                canonicalArgsHash: "same-patch",
                succeeded: false,
                isReadOnly: false,
                targetLabel: "src/web/api.ts",
            });
        const read = () =>
            tracker.recordToolCall({
                toolName: "repo_read_file",
                canonicalArgsHash: "read-api",
                succeeded: true,
                isReadOnly: true,
                targetLabel: "src/web/api.ts",
            });

        for (let i = 0; i < 15; i += 1) {
            expect(
                tracker.recordToolCall({
                    toolName: "repo_read_file",
                    canonicalArgsHash: "read-same-file",
                    succeeded: true,
                    isReadOnly: true,
                }).decision,
            ).toBe("continue");
        }

        expect(patch().decision).toBe("continue");
        read();
        expect(patch().decision).toBe("continue");
        read();
        const warn = patch();
        expect(warn.decision).toBe("warn");
        expect(warn.code).toBe("LOOP_DETECTED");
        expect(warn.reason).toContain("repo_read_file");
        expect(warn.reason).toContain("src/web/api.ts");
        expect(patch().decision).toBe("continue");
        expect(patch().decision).toBe("abort");
    });

    it("resets retry streak on effective change or verification pass and switches strategy", () => {
        for (const progress of [{ hadEffectiveProgress: true }, { verificationPassed: true }]) {
            const tracker = new CircuitBreakerTracker();
            const check = () =>
                tracker.recordToolCall({
                    toolName: "sandbox_exec",
                    canonicalArgsHash: "typecheck-cmd",
                    succeeded: true,
                    isReadOnly: false,
                });
            check();
            check();
            expect(check().decision).toBe("warn");
            tracker.recordToolCall({
                toolName: progress.hadEffectiveProgress ? "fs_write_file" : "sandbox_exec",
                canonicalArgsHash: "progress",
                succeeded: true,
                ...progress,
            });
            expect(check().decision).toBe("continue");
        }

        const switcher = new CircuitBreakerTracker();
        const call = (key: string, extra = {}) =>
            switcher.recordToolCall({
                toolName: "fs_write_file",
                canonicalArgsHash: key,
                succeeded: true,
                hadEffectiveProgress: false,
                isReadOnly: false,
                ...extra,
            });
        expect(call("a").decision).toBe("continue");
        expect(call("a").decision).toBe("continue");
        expect(call("b").decision).toBe("continue");
        expect(call("a").decision).toBe("continue");
        expect(call("noop", { hadEffectiveProgress: false }).decision).toBe("continue");
        expect(call("noop").decision).toBe("continue");
        expect(call("noop").decision).toBe("warn");
        expect(call("noop").decision).toBe("continue");
        expect(call("noop").decision).toBe("abort");
    });

    it("keeps CONSECUTIVE_TOOL_ERRORS independent from repeat warn and read-only exemption", () => {
        const readTracker = new CircuitBreakerTracker();
        for (let i = 1; i < 5; i += 1) {
            expect(
                readTracker.recordToolCall({
                    toolName: "repo_read_file",
                    canonicalArgsHash: `missing-${i}`,
                    succeeded: false,
                    isReadOnly: true,
                }).decision,
            ).toBe("continue");
        }
        expect(
            readTracker.recordToolCall({
                toolName: "repo_read_file",
                canonicalArgsHash: "missing-5",
                succeeded: false,
                isReadOnly: true,
            }),
        ).toMatchObject({ decision: "abort", code: "CONSECUTIVE_TOOL_ERRORS" });

        const altTracker = new CircuitBreakerTracker();
        const keys = ["a", "b", "a", "b"];
        for (const key of keys) {
            expect(
                altTracker.recordToolCall({
                    toolName: "fs_patch_file",
                    canonicalArgsHash: key,
                    succeeded: false,
                    isReadOnly: false,
                }).decision,
            ).toBe("continue");
        }
        expect(
            altTracker.recordToolCall({
                toolName: "fs_patch_file",
                canonicalArgsHash: "a",
                succeeded: false,
                isReadOnly: false,
            }),
        ).toMatchObject({ decision: "abort", code: "CONSECUTIVE_TOOL_ERRORS" });
    });

    it("matches only real verification command invocations", () => {
        expect(isVerificationCommandText("npm run typecheck")).toBe(true);
        expect(isVerificationCommandText("pnpm run build")).toBe(true);
        expect(isVerificationCommandText("npx tsc --noEmit")).toBe(true);
        expect(isVerificationCommandText("vitest run")).toBe(true);
        expect(isVerificationCommandText("cat test.ts")).toBe(false);
        expect(isVerificationCommandText("ls build")).toBe(false);
        expect(isVerificationCommandText("npm install")).toBe(false);
    });

    it("triggers CONSECUTIVE_TOOL_ERRORS, REPAIR_STALLED, and REPAIR_BUDGET_EXHAUSTED", () => {
        const errTracker = new CircuitBreakerTracker();
        for (let i = 1; i <= 4; i += 1) {
            expect(
                errTracker.recordToolCall({
                    toolName: "sandbox_exec",
                    canonicalArgsHash: `h${i}`,
                    succeeded: false,
                }).decision,
            ).toBe("continue");
        }
        expect(
            errTracker.recordToolCall({
                toolName: "sandbox_exec",
                canonicalArgsHash: "h5",
                succeeded: false,
            }),
        ).toMatchObject({ decision: "abort", code: "CONSECUTIVE_TOOL_ERRORS" });

        const stallTracker = new CircuitBreakerTracker();
        expect(stallTracker.recordRepairRound(["ac_auth_401:failed"]).decision).toBe("continue");
        expect(stallTracker.recordRepairRound(["ac_auth_401:failed"])).toMatchObject({
            decision: "abort",
            code: "REPAIR_STALLED",
        });

        const budgetTracker = new CircuitBreakerTracker();
        expect(budgetTracker.recordRepairRound(["sig_1"]).decision).toBe("continue");
        expect(budgetTracker.recordRepairRound(["sig_2"]).decision).toBe("continue");
        expect(budgetTracker.recordRepairRound(["sig_3"]).decision).toBe("continue");
        expect(budgetTracker.recordRepairRound(["sig_4"])).toMatchObject({
            decision: "abort",
            code: "REPAIR_BUDGET_EXHAUSTED",
        });
    });
});
