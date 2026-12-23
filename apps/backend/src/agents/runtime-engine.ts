import { createHash } from "node:crypto";
import {
    agentRoles,
    type AgentRole,
    type OperationErrorCode,
    type agentExecutionStatuses,
    type agentTaskStatuses,
} from "@app-builder/contracts";
import { AppError } from "../domains/errors.js";

export {
    DEFAULT_TOOL_REGISTRY,
    reconcileUnknownToolCall,
    resolveEffectiveTools,
    type RuntimeToolCallStatus,
    type SideEffectLevel,
    type ToolAccessFilter,
    type ToolDefinition,
    type ToolReconciliationDecision,
    type UnknownToolCallRecord,
} from "./tool-registry.js";

export type AgentTaskStatus = (typeof agentTaskStatuses)[number];
export type AgentExecutionStatus = (typeof agentExecutionStatuses)[number];

export interface DagTaskNode {
    readonly id: string;
    readonly role: AgentRole;
    readonly status: AgentTaskStatus;
    readonly dependsOn: readonly string[];
}

export interface CycleDetectionResult {
    readonly hasCycle: boolean;
    readonly cyclePath: readonly string[];
}

export interface DagValidationOptions {
    readonly maxDepth?: number;
    readonly maxTasks?: number;
}

export interface ExecutionLeaseState {
    readonly executionId: string;
    readonly workerId: string;
    readonly leaseGeneration: number;
    readonly leaseExpiresAtMs: number;
    readonly status: AgentExecutionStatus;
}

export interface ExecutionLeaseClaim {
    readonly executionId: string;
    readonly workerId: string;
    readonly leaseGeneration: number;
}

export interface CircuitBreakerConfig {
    readonly loopWarnThreshold?: number;
    readonly loopAbortThreshold?: number;
    readonly maxConsecutiveToolErrors?: number;
    readonly maxStalledRepairRounds?: number;
    readonly maxRepairRounds?: number;
}

export interface CircuitBreakerDecision {
    readonly decision: "continue" | "warn" | "abort";
    readonly code?: OperationErrorCode;
    readonly reason?: string;
}

const VALID_ROLE_SET = new Set<string>(agentRoles);

export function detectCycle(tasks: readonly DagTaskNode[]): CycleDetectionResult {
    const nodeMap = new Map<string, DagTaskNode>();
    for (const task of tasks) {
        nodeMap.set(task.id, task);
    }

    const state = new Map<string, "visiting" | "visited">();
    const stack: string[] = [];

    const dfs = (taskId: string): readonly string[] | null => {
        state.set(taskId, "visiting");
        stack.push(taskId);
        const task = nodeMap.get(taskId);
        for (const depId of task?.dependsOn ?? []) {
            if (!nodeMap.has(depId)) continue;
            if (state.get(depId) === "visiting") {
                const startIdx = stack.indexOf(depId);
                return [...stack.slice(startIdx), depId];
            }
            if (!state.has(depId)) {
                const found = dfs(depId);
                if (found) return found;
            }
        }
        stack.pop();
        state.set(taskId, "visited");
        return null;
    };

    for (const task of tasks) {
        if (!state.has(task.id)) {
            const cycle = dfs(task.id);
            if (cycle) {
                return { hasCycle: true, cyclePath: cycle };
            }
        }
    }
    return { hasCycle: false, cyclePath: [] };
}

function computeTaskDepth(
    taskId: string,
    nodeMap: ReadonlyMap<string, DagTaskNode>,
    memo: Map<string, number>,
): number {
    const cached = memo.get(taskId);
    if (cached !== undefined) return cached;
    const node = nodeMap.get(taskId);
    if (!node || node.dependsOn.length === 0) {
        memo.set(taskId, 1);
        return 1;
    }
    let maxParentDepth = 0;
    for (const depId of node.dependsOn) {
        maxParentDepth = Math.max(maxParentDepth, computeTaskDepth(depId, nodeMap, memo));
    }
    const depth = maxParentDepth + 1;
    memo.set(taskId, depth);
    return depth;
}

function buildValidatedNodeMap(tasks: readonly DagTaskNode[]): Map<string, DagTaskNode> {
    const nodeMap = new Map<string, DagTaskNode>();
    for (const task of tasks) {
        if (!VALID_ROLE_SET.has(task.role)) {
            throw new AppError({
                statusCode: 422,
                code: "VALIDATION_ERROR",
                message: `Unknown agent role '${task.role}' on task '${task.id}'.`,
            });
        }
        nodeMap.set(task.id, task);
    }
    for (const task of tasks) {
        for (const depId of task.dependsOn) {
            if (!nodeMap.has(depId)) {
                throw new AppError({
                    statusCode: 422,
                    code: "VALIDATION_ERROR",
                    message: `Task '${task.id}' depends on missing task '${depId}'.`,
                });
            }
        }
    }
    return nodeMap;
}

export function validateTaskGraph(
    tasks: readonly DagTaskNode[],
    options?: DagValidationOptions,
): void {
    const maxTasks = options?.maxTasks ?? 20;
    const maxDepth = options?.maxDepth ?? 8;
    if (tasks.length > maxTasks) {
        throw new AppError({
            statusCode: 422,
            code: "VALIDATION_ERROR",
            message: `Task graph exceeds maximum allowed tasks (${maxTasks}).`,
        });
    }
    const nodeMap = buildValidatedNodeMap(tasks);
    const cycle = detectCycle(tasks);
    if (cycle.hasCycle) {
        throw new AppError({
            statusCode: 422,
            code: "VALIDATION_ERROR",
            message: `Task graph contains a cycle: ${cycle.cyclePath.join(" -> ")}.`,
            details: { cyclePath: cycle.cyclePath },
        });
    }
    const depthMemo = new Map<string, number>();
    for (const task of tasks) {
        if (computeTaskDepth(task.id, nodeMap, depthMemo) > maxDepth) {
            throw new AppError({
                statusCode: 422,
                code: "VALIDATION_ERROR",
                message: `Task graph exceeds maximum depth (${maxDepth}).`,
            });
        }
    }
}

export function selectNextReadyTasks(
    tasks: readonly DagTaskNode[],
    maxConcurrency = 3,
): DagTaskNode[] {
    const statusById = new Map<string, AgentTaskStatus>();
    let runningCount = 0;

    for (const task of tasks) {
        statusById.set(task.id, task.status);
        if (task.status === "running") {
            runningCount += 1;
        }
    }

    const availableSlots = Math.max(0, maxConcurrency - runningCount);
    if (availableSlots === 0) return [];

    const readyCandidates: DagTaskNode[] = [];
    for (const task of tasks) {
        const eligibleState =
            task.status === "pending" || task.status === "blocked" || task.status === "ready";
        if (!eligibleState) continue;
        const depsSatisfied = task.dependsOn.every(
            (depId) => statusById.get(depId) === "succeeded",
        );
        if (depsSatisfied) {
            readyCandidates.push(task);
        }
        if (readyCandidates.length >= availableSlots) break;
    }
    return readyCandidates;
}

export function assertExecutionAuthority(
    current: ExecutionLeaseState,
    claim: ExecutionLeaseClaim,
    nowMs: number,
): void {
    if (current.executionId !== claim.executionId) {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: "Execution ID mismatch on lease authority check.",
            details: { reason: "EXECUTION_ID_MISMATCH" },
        });
    }
    if (current.status !== "running") {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: `Execution '${current.executionId}' is not running (status=${current.status}).`,
            details: { reason: "EXECUTION_NOT_RUNNING", status: current.status },
        });
    }
    if (current.workerId !== claim.workerId || current.leaseGeneration !== claim.leaseGeneration) {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: "Stale execution lease generation or worker mismatch.",
            details: {
                reason: "STALE_EXECUTION_LEASE",
                expectedGeneration: current.leaseGeneration,
                claimedGeneration: claim.leaseGeneration,
            },
        });
    }
    if (nowMs > current.leaseExpiresAtMs) {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: "Execution lease has expired.",
            details: { reason: "LEASE_EXPIRED", expiredAtMs: current.leaseExpiresAtMs },
        });
    }
}

function stableSerializeArgs(value: unknown): string {
    if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
    if (Array.isArray(value)) return `[${value.map(stableSerializeArgs).join(",")}]`;
    const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => `${JSON.stringify(key)}:${stableSerializeArgs(entry)}`);
    return `{${entries.join(",")}}`;
}

export function canonicalToolArgsHash(value: unknown): string {
    return createHash("sha256").update(stableSerializeArgs(value)).digest("hex");
}

export function isVerificationCommandText(command: string): boolean {
    return (
        /(?:^|[\s;&|])(?:npm\s+run\s+|pnpm\s+(?:run\s+)?|yarn\s+(?:run\s+)?)(?:typecheck|lint|test|build)\b/.test(
            command,
        ) || /(?:^|[\s;&|])(?:npx\s+)?(?:tsc|vitest|eslint)(?:\s|$)/.test(command)
    );
}

function repeatCorrectionHint(toolName: string, count: number, targetLabel?: string): string {
    const target = targetLabel ? ` on ${targetLabel}` : "";
    if (toolName === "fs_patch_file") {
        return `Attempt ${count} of identical fs_patch_file arguments${target} produced no change. Stop retrying the same target. Read the latest file with repo_read_file to copy exact text including indentation and newlines, or switch to fs_write_file to rewrite the file.`;
    }
    if (toolName === "fs_write_file") {
        return `Attempt ${count} of identical fs_write_file content${target} produced no change. Stop rewriting unchanged content; make a concrete edit based on current files or run verification.`;
    }
    return `Attempt ${count} with identical ${toolName} arguments${target} made no progress. Change approach based on the latest tool results instead of repeating the same call.`;
}

export class CircuitBreakerTracker {
    private readonly loopWarnThreshold: number;
    private readonly loopAbortThreshold: number;
    private readonly maxConsecutiveToolErrors: number;
    private readonly maxStalledRepairRounds: number;
    private readonly maxRepairRounds: number;

    private repeatKey: string | undefined;
    private repeatCount = 0;
    private consecutiveErrors = 0;
    private repairRounds = 0;
    private readonly signatureStreak = new Map<string, number>();

    constructor(config?: CircuitBreakerConfig) {
        this.loopWarnThreshold = config?.loopWarnThreshold ?? 3;
        this.loopAbortThreshold = config?.loopAbortThreshold ?? 5;
        this.maxConsecutiveToolErrors = config?.maxConsecutiveToolErrors ?? 5;
        this.maxStalledRepairRounds = config?.maxStalledRepairRounds ?? 2;
        this.maxRepairRounds = config?.maxRepairRounds ?? 3;
    }

    recordToolCall(input: {
        readonly toolName: string;
        readonly canonicalArgsHash: string;
        readonly succeeded: boolean;
        readonly hadEffectiveProgress?: boolean;
        readonly isReadOnly?: boolean;
        readonly verificationPassed?: boolean;
        readonly targetLabel?: string;
    }): CircuitBreakerDecision {
        this.consecutiveErrors =
            input.succeeded || input.hadEffectiveProgress ? 0 : this.consecutiveErrors + 1;
        const repeatDecision = this.trackRepeatWindow(input);
        if (repeatDecision?.decision === "abort") return repeatDecision;
        const errorDecision = this.checkConsecutiveErrors();
        return errorDecision.decision === "abort"
            ? errorDecision
            : (repeatDecision ?? errorDecision);
    }

    private trackRepeatWindow(input: {
        readonly toolName: string;
        readonly canonicalArgsHash: string;
        readonly hadEffectiveProgress?: boolean;
        readonly isReadOnly?: boolean;
        readonly verificationPassed?: boolean;
        readonly targetLabel?: string;
    }): CircuitBreakerDecision | null {
        if (input.hadEffectiveProgress || input.verificationPassed) {
            this.repeatKey = undefined;
            this.repeatCount = 0;
            return { decision: "continue" };
        }
        if (input.isReadOnly) return { decision: "continue" };
        const key = `${input.toolName}:${input.canonicalArgsHash}`;
        this.repeatCount = key === this.repeatKey ? this.repeatCount + 1 : 1;
        this.repeatKey = key;
        if (this.repeatCount >= this.loopAbortThreshold) {
            const target = input.targetLabel ? ` on ${input.targetLabel}` : "";
            return {
                decision: "abort",
                code: "LOOP_DETECTED",
                reason: `${input.toolName} repeated ${this.repeatCount} times without file changes or passing verification${target}.`,
            };
        }
        if (this.repeatCount === this.loopWarnThreshold) {
            return {
                decision: "warn",
                code: "LOOP_DETECTED",
                reason: repeatCorrectionHint(input.toolName, this.repeatCount, input.targetLabel),
            };
        }
        return null;
    }

    private checkConsecutiveErrors(): CircuitBreakerDecision {
        if (this.consecutiveErrors >= this.maxConsecutiveToolErrors) {
            return {
                decision: "abort",
                code: "CONSECUTIVE_TOOL_ERRORS",
                reason: `Reached ${this.consecutiveErrors} consecutive tool errors without progress.`,
            };
        }
        return { decision: "continue" };
    }

    recordRepairRound(blockingFailureSignatures: readonly string[]): CircuitBreakerDecision {
        this.repairRounds += 1;
        const uniqueCurrent = new Set(blockingFailureSignatures);

        for (const existingKey of this.signatureStreak.keys()) {
            if (!uniqueCurrent.has(existingKey)) {
                this.signatureStreak.delete(existingKey);
            }
        }

        for (const signature of uniqueCurrent) {
            const streak = (this.signatureStreak.get(signature) ?? 0) + 1;
            this.signatureStreak.set(signature, streak);
            if (streak >= this.maxStalledRepairRounds) {
                return {
                    decision: "abort",
                    code: "REPAIR_STALLED",
                    reason: `Blocking failure '${signature}' repeated for ${streak} consecutive repair rounds.`,
                };
            }
        }

        if (this.repairRounds > this.maxRepairRounds) {
            return {
                decision: "abort",
                code: "REPAIR_BUDGET_EXHAUSTED",
                reason: `Exceeded maximum automatic repair rounds (${this.maxRepairRounds}).`,
            };
        }

        return { decision: "continue" };
    }
}
