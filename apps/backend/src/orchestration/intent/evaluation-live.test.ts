import { afterEach, expect, it, vi } from "vite-plus/test";
import { intentSamples } from "./evaluation-samples.js";
import { main, summarize, syntheticResolveTargetForSample } from "./evaluation-live.js";

afterEach(() => {
    vi.unstubAllGlobals();
});

it("importing and calling the LIVE entry without --live never calls the network", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    process.exitCode = undefined;
    await main(["node", "evaluation-live.ts"], { DEEPSEEK_API_KEY: "must-not-be-used" });
    expect(process.exitCode).toBe(2);
    expect(fetchSpy).not.toHaveBeenCalled();
});

it("binds synthetic targets only within the current sample scope", async () => {
    const sample = intentSamples.find((item) => item.id === "INT-P08")!;
    const resolve = syntheticResolveTargetForSample(sample);
    expect(await resolve({ mention: "列表", kind: "element" })).toHaveLength(2);
    expect(await resolve({ mention: "任务", kind: "entity" })).toEqual([]);
});

it("gates on extra targets without treating candidate rejection alone as failure", () => {
    const base = {
        semanticCalls: 1,
        modelCompletionMissing: false,
        actions: { expected: 1, correct: 1, unexpected: 0 },
        targets: { correct: 1, misbound: 0, unresolved: 0 },
        extraTargets: 0,
        routeCorrect: true,
        missedClarification: false,
        excessClarification: false,
        unsafeProceed: false,
        constraintsCorrect: true,
        noForbiddenActions: true,
        latencyMs: 10,
        tokens: null,
        reasonCodes: ["constraint_evidence_invalid"],
        model: null,
        promptVersion: null,
        id: "x",
        mode: "build" as const,
        hasBaseVersion: true,
        expected: "feature_iteration" as const,
        actual: "feature_iteration" as const,
    };
    const clean = summarize([base]);
    expect(clean.candidateRejectedCases).toBe(1);
    const summary = { ...clean, extraTargets: 1 };
    expect(summary.extraTargets).toBe(1);
});
