import { expect, it } from "vite-plus/test";
import { InMemorySandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { budgetedSandbox } from "./budgeted-sandbox.js";
import type { RunBudgetSnapshot } from "./run-budget.js";

it("passes cancellation and the remaining time to an active sandbox command", async () => {
    const controller = new AbortController();
    const reason = new Error("Run deadline reached");
    const budget: RunBudgetSnapshot = {
        policy_version: 2,
        max_cost: 10,
        duration_limit_ms: 1_000,
        request_limit: 1000,
        repair_limit: 3,
        elapsed_ms: 750,
    };
    let starts = 0;
    const provider = new InMemorySandboxProvider({
        execHandler: async (_instance, _command, options) => {
            starts += 1;
            expect(options?.timeoutMs).toBe(250);
            expect(options?.signal).toBe(controller.signal);
            controller.abort(reason);
            options?.signal?.throwIfAborted();
            throw new Error("Cancellation was not forwarded");
        },
    });
    const sandbox = await provider.provision({ name: "budget", kind: "build", image: "node:22" });
    const bounded = budgetedSandbox(provider, budget, controller.signal);
    await expect(
        bounded.exec(sandbox.id, ["npm", "run", "build"], { timeoutMs: 120_000 }),
    ).rejects.toBe(reason);
    await expect(bounded.exec(sandbox.id, ["npm", "run", "build"])).rejects.toBe(reason);
    expect(starts).toBe(1);
    await bounded.terminate(sandbox.id);
});

it("blocks file operations at the wall-clock budget and normalizes rejected aborts", async () => {
    const controller = new AbortController();
    const deadline = Object.assign(new Error("duration limit"), { code: "BUDGET_EXCEEDED" });
    const budget: RunBudgetSnapshot = {
        policy_version: 2,
        max_cost: 10,
        duration_limit_ms: 500,
        request_limit: 100,
        repair_limit: 3,
        elapsed_ms: 500,
    };
    let writes = 0;
    const provider = new InMemorySandboxProvider({
        execHandler: async () => Promise.reject(new Error("raw transport abort")),
    });
    provider.writeFiles = async () => {
        writes += 1;
    };
    const bounded = budgetedSandbox(provider, budget, controller.signal);
    await expect(bounded.writeFiles?.("sbx", [])).rejects.toMatchObject({
        code: "BUDGET_EXCEEDED",
        details: { reason: "RUN_DURATION_LIMIT" },
    });
    expect(writes).toBe(0);

    const activeBudget = { ...budget, elapsed_ms: 10 };
    const wrapped = new Proxy(provider, {
        get(target, prop, receiver) {
            if (prop === "exec") {
                return (_id: string, _cmd: readonly string[], opts?: { signal?: AbortSignal }) =>
                    new Promise((_, reject) => {
                        opts?.signal?.addEventListener("abort", () =>
                            reject(new Error("plain transport failure")),
                        );
                    });
            }
            return Reflect.get(target, prop, receiver);
        },
    });
    const liveBounded = budgetedSandbox(wrapped, activeBudget, controller.signal);
    const pending = liveBounded.exec("sbx", ["sleep", "10"], { timeoutMs: 5_000 });
    setTimeout(() => controller.abort(deadline), 20);
    await expect(pending).rejects.toBe(deadline);
});
