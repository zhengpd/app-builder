import { describe, expect, it } from "vite-plus/test";
import { AppError } from "../domains/errors.js";
import {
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

    it("triggers LOOP_DETECTED, CONSECUTIVE_TOOL_ERRORS, REPAIR_STALLED, and REPAIR_BUDGET_EXHAUSTED", () => {
        const loopTracker = new CircuitBreakerTracker();
        expect(
            loopTracker.recordToolCall({
                toolName: "repo_search",
                canonicalArgsHash: "h1",
                succeeded: true,
            }).decision,
        ).toBe("continue");
        expect(
            loopTracker.recordToolCall({
                toolName: "repo_search",
                canonicalArgsHash: "h1",
                succeeded: true,
            }).decision,
        ).toBe("continue");
        expect(
            loopTracker.recordToolCall({
                toolName: "repo_search",
                canonicalArgsHash: "h1",
                succeeded: true,
            }),
        ).toMatchObject({ decision: "warn", code: "LOOP_DETECTED" });
        expect(
            loopTracker.recordToolCall({
                toolName: "repo_search",
                canonicalArgsHash: "h1",
                succeeded: true,
            }),
        ).toMatchObject({ decision: "abort", code: "LOOP_DETECTED" });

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
