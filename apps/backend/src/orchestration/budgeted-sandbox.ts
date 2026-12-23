import type { SandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import { activeTimeUsed, durationLimitError, type RunBudgetSnapshot } from "./run-budget.js";

function assertSandboxBudget(signal: AbortSignal, budget: RunBudgetSnapshot): void {
    signal.throwIfAborted();
    if (activeTimeUsed(budget) >= budget.duration_limit_ms) throw durationLimitError(budget);
}

function normalizeAbortError(error: unknown, signal: AbortSignal): unknown {
    return signal.aborted ? (signal.reason ?? error) : error;
}

function guardedFileOps(
    provider: SandboxProvider,
    budget: RunBudgetSnapshot,
    signal: AbortSignal,
): Pick<SandboxProvider, "writeFiles" | "readFile" | "listFiles" | "deleteFiles"> {
    const guard = () => assertSandboxBudget(signal, budget);
    const wrap = async <T>(work: () => Promise<T>): Promise<T> => {
        guard();
        const result = await work();
        guard();
        return result;
    };
    return {
        writeFiles: provider.writeFiles
            ? (instanceId, files) => wrap(() => provider.writeFiles!(instanceId, files))
            : undefined,
        readFile: provider.readFile
            ? (instanceId, filePath) => wrap(() => provider.readFile!(instanceId, filePath))
            : undefined,
        listFiles: provider.listFiles
            ? (instanceId, dirPath) => wrap(() => provider.listFiles!(instanceId, dirPath))
            : undefined,
        deleteFiles: provider.deleteFiles
            ? (instanceId, paths) => wrap(() => provider.deleteFiles!(instanceId, paths))
            : undefined,
    };
}

/** Bound commands and file operations to the Run deadline while retaining provider timeouts. */
export function budgetedSandbox(
    provider: SandboxProvider,
    budget: RunBudgetSnapshot,
    signal: AbortSignal,
): SandboxProvider {
    const fileOps = guardedFileOps(provider, budget, signal);
    return {
        ...fileOps,
        provision: async (spec) => {
            assertSandboxBudget(signal, budget);
            const instance = await provider.provision(spec);
            assertSandboxBudget(signal, budget);
            return instance;
        },
        async exec(instanceId, command, options) {
            assertSandboxBudget(signal, budget);
            const remaining = budget.duration_limit_ms - activeTimeUsed(budget);
            try {
                const result = await provider.exec(instanceId, command, {
                    ...options,
                    signal: options?.signal ? AbortSignal.any([signal, options.signal]) : signal,
                    timeoutMs: Math.min(options?.timeoutMs ?? 120_000, remaining),
                });
                assertSandboxBudget(signal, budget);
                return result;
            } catch (error) {
                throw normalizeAbortError(error, signal);
            }
        },
        stop: provider.stop.bind(provider),
        terminate: provider.terminate.bind(provider),
        healthCheck: provider.healthCheck.bind(provider),
        listLiveInstances: provider.listLiveInstances?.bind(provider),
        getEndpointUrl: provider.getEndpointUrl?.bind(provider),
    };
}
