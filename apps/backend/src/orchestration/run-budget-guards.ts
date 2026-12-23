import { eq } from "drizzle-orm";
import { AppError } from "../domains/errors.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import { projectOperations } from "../infrastructure/db/schema/index.js";
import { readRunUsage } from "./model-attempt-ledger.js";
import {
    activeTimeUsed,
    currentRunBudget,
    durationLimitError,
    type RunBudgetSnapshot,
} from "./run-budget.js";
import type { LoadedOpContext } from "./operation-loop.js";

export function unconfirmedBudgetReason(
    budget: RunBudgetSnapshot,
    usage: { cost: number; requests: number },
    now = Date.now(),
): "RUN_DURATION_LIMIT" | "RUN_COST_LIMIT" | "RUN_REQUEST_SAFETY_LIMIT" | undefined {
    if (activeTimeUsed(budget, now) >= budget.duration_limit_ms) return "RUN_DURATION_LIMIT";
    if (usage.cost >= budget.max_cost) return "RUN_COST_LIMIT";
    if (usage.requests >= budget.request_limit) return "RUN_REQUEST_SAFETY_LIMIT";
    return;
}

export async function ensureRunBudgetAllowsUnconfirmedWork(
    db: AppDatabase,
    ctx: LoadedOpContext,
    completed: boolean,
): Promise<void> {
    if (completed) return;
    ctx.runSignal?.throwIfAborted();
    const [[operation], usage] = await Promise.all([
        db
            .select({ budgetSnapshot: projectOperations.budgetSnapshot })
            .from(projectOperations)
            .where(eq(projectOperations.id, ctx.operation.id)),
        readRunUsage(db, ctx.operation.id),
    ]);
    const budget = currentRunBudget(operation?.budgetSnapshot);
    if (!budget) return;
    const reason = unconfirmedBudgetReason(budget, usage);
    if (!reason) return;
    if (reason === "RUN_DURATION_LIMIT") throw durationLimitError(budget);
    throw new AppError({
        code: "BUDGET_EXCEEDED",
        statusCode: 422,
        message: "Run model budget exhausted before the Engineer confirmed completion.",
        details: {
            reason,
            budget_used_usd: usage.cost,
            cost_limit_usd: budget.max_cost,
            requests: usage.requests,
            request_limit: budget.request_limit,
        },
    });
}

export function isRunResourceBudgetError(error: unknown): boolean {
    if (!(error instanceof AppError) || error.code !== "BUDGET_EXCEEDED") return false;
    const reason = error.details?.reason;
    return (
        reason === undefined ||
        reason === "RUN_COST_LIMIT" ||
        reason === "RUN_DURATION_LIMIT" ||
        reason === "RUN_REQUEST_SAFETY_LIMIT"
    );
}
