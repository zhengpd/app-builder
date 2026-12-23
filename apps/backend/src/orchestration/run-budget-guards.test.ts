import { describe, expect, it } from "vite-plus/test";
import { AppError } from "../domains/errors.js";
import { isRunResourceBudgetError, unconfirmedBudgetReason } from "./run-budget-guards.js";
import type { RunBudgetSnapshot } from "./run-budget.js";

const budget: RunBudgetSnapshot = {
    policy_version: 2,
    max_cost: 10,
    duration_limit_ms: 60_000,
    request_limit: 100,
    repair_limit: 3,
    elapsed_ms: 0,
    active_since_ms: 0,
};

describe("unconfirmedBudgetReason", () => {
    it("allows work strictly below all three limits and rejects at exact boundaries", () => {
        expect(
            unconfirmedBudgetReason(budget, { cost: 9.99, requests: 99 }, 59_999),
        ).toBeUndefined();
        expect(unconfirmedBudgetReason(budget, { cost: 10, requests: 1 }, 0)).toBe(
            "RUN_COST_LIMIT",
        );
        expect(unconfirmedBudgetReason(budget, { cost: 1, requests: 100 }, 0)).toBe(
            "RUN_REQUEST_SAFETY_LIMIT",
        );
        expect(unconfirmedBudgetReason(budget, { cost: 1, requests: 1 }, 60_000)).toBe(
            "RUN_DURATION_LIMIT",
        );
    });

    it("counts the active interval and prioritizes duration when all limits are hit", () => {
        const active = { ...budget, elapsed_ms: 10_000, active_since_ms: 1_000 };
        expect(unconfirmedBudgetReason(active, { cost: 0, requests: 0 }, 50_999)).toBeUndefined();
        expect(unconfirmedBudgetReason(active, { cost: 10, requests: 100 }, 51_000)).toBe(
            "RUN_DURATION_LIMIT",
        );
    });
});

describe("isRunResourceBudgetError", () => {
    it("separates Run resource budget limits from model context precheck limits", () => {
        const make = (reason?: string) =>
            new AppError({
                code: "BUDGET_EXCEEDED",
                statusCode: 422,
                message: "budget",
                ...(reason ? { details: { reason } } : {}),
            });
        expect(isRunResourceBudgetError(make("RUN_COST_LIMIT"))).toBe(true);
        expect(isRunResourceBudgetError(make("RUN_DURATION_LIMIT"))).toBe(true);
        expect(isRunResourceBudgetError(make("RUN_REQUEST_SAFETY_LIMIT"))).toBe(true);
        expect(isRunResourceBudgetError(make())).toBe(true);
        expect(isRunResourceBudgetError(make("MODEL_CONTEXT_LIMIT"))).toBe(false);
        expect(isRunResourceBudgetError(make("TASK_ATTEMPT_LIMIT"))).toBe(false);
        expect(isRunResourceBudgetError(new Error("other"))).toBe(false);
    });
});
