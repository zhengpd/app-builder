import { sql, type SQL } from "drizzle-orm";
import { AppError } from "../domains/errors.js";
import { projectOperations } from "../infrastructure/db/schema/index.js";
import type { BackendEnv } from "../config/env.js";

export interface RunBudgetSnapshot {
    readonly policy_version: 2;
    readonly max_cost: number;
    readonly duration_limit_ms: number;
    readonly request_limit: number;
    readonly repair_limit: number;
    readonly elapsed_ms: number;
    readonly active_since_ms?: number;
}

export function newRunBudget(env: BackendEnv, kind: string): RunBudgetSnapshot {
    return {
        policy_version: 2,
        max_cost: env.AB_DEFAULT_RUN_MAX_COST_USD,
        duration_limit_ms: env.AB_DEFAULT_RUN_MAX_DURATION_SECONDS * 1_000,
        request_limit: kind === "plan" ? 1_024 : 4_096,
        repair_limit: env.AB_MAX_REPAIR_ROUNDS,
        elapsed_ms: 0,
    };
}

export function currentRunBudget(value: unknown): RunBudgetSnapshot | undefined {
    if (typeof value !== "object" || value === null || !("policy_version" in value)) return;
    if (value.policy_version === 2) return value as RunBudgetSnapshot;
}

export function activeTimeUsed(budget: RunBudgetSnapshot, now = Date.now()): number {
    return budget.elapsed_ms + Math.max(0, now - (budget.active_since_ms ?? now));
}

export function durationLimitError(budget: RunBudgetSnapshot): AppError {
    return new AppError({
        code: "BUDGET_EXCEEDED",
        statusCode: 422,
        message: "Run active execution time limit reached.",
        details: {
            reason: "RUN_DURATION_LIMIT",
            duration_limit_ms: budget.duration_limit_ms,
            elapsed_ms: activeTimeUsed(budget),
        },
    });
}

// The caller closes the interval in the same row update that releases its claim.
export function closeRunClock(now: Date): SQL {
    const snapshot = projectOperations.budgetSnapshot;
    const leaseEnd = projectOperations.workerLeaseExpiresAt;
    const nowMs = now.getTime();
    return sql`case when ${snapshot}->>'policy_version' = '2' and ${snapshot} ? 'active_since_ms'
        then (${snapshot} - 'active_since_ms') || jsonb_build_object('elapsed_ms',
            (${snapshot}->>'elapsed_ms')::bigint + greatest(0,
                least(${nowMs}::bigint, coalesce(floor(extract(epoch from ${leaseEnd}) * 1000)::bigint, ${nowMs}::bigint))
                - (${snapshot}->>'active_since_ms')::bigint))
        else ${snapshot} end`;
}

export function openRunClock(now: Date, initial?: RunBudgetSnapshot): SQL {
    const previous = closeRunClock(now);
    const snapshot = initial
        ? sql`coalesce(${previous}, ${JSON.stringify(initial)}::jsonb)`
        : previous;
    return sql`case when ${snapshot}->>'policy_version' = '2'
        then ${snapshot} || jsonb_build_object('active_since_ms', ${now.getTime()}::bigint)
        else ${snapshot} end`;
}

export function armRunDeadline(budget: RunBudgetSnapshot, controller: AbortController): () => void {
    const remaining = budget.duration_limit_ms - activeTimeUsed(budget);
    if (remaining <= 0) {
        controller.abort(durationLimitError(budget));
        return () => {};
    }
    const timer = setTimeout(() => controller.abort(durationLimitError(budget)), remaining);
    timer.unref();
    return () => clearTimeout(timer);
}
