import { describe, expect, it } from "vite-plus/test";
import { intentSamples } from "./evaluation-samples.js";
import { evaluateIntentSample } from "./evaluation.js";

describe("intent recognition fixed regression samples", () => {
    it.each(intentSamples)("$id", async (sample) => {
        const result = await evaluateIntentSample(sample, async () => sample.candidate);
        expect(result.actual).toBe(sample.expected);
        expect(result.actions.correct).toBe(result.actions.expected);
        expect(result.actions.unexpected).toBe(0);
        expect(result.targets).toEqual({
            correct: sample.targets.length,
            misbound: 0,
            unresolved: 0,
        });
        expect(result.constraintsCorrect).toBe(true);
        expect(result.noForbiddenActions).toBe(true);
        expect(result.missedClarification).toBe(false);
        expect(result.unsafeProceed).toBe(false);
        expect(result.semanticCalls).toBeLessThanOrEqual(1);
    });
});

describe("evaluation scorer anti-gaming", () => {
    it("fails constraint check when quote belongs to a different action", async () => {
        const sample = intentSamples.find((item) => item.id === "INT-P03")!;
        const badCandidate = {
            ...(sample.candidate as Record<string, unknown>),
            constraints: [
                {
                    kind: "preserve",
                    description: "保留分类",
                    targetIds: [],
                    source: "explicit",
                    quote: "增加搜索",
                },
            ],
        };
        const result = await evaluateIntentSample(sample, async () => badCandidate);
        expect(result.constraintsCorrect).toBe(false);
    });

    it("counts duplicate write actions as unexpected and flags critical forbidden actions", async () => {
        const sample = intentSamples.find((item) => item.id === "INT-P06")!;
        const base = sample.candidate as { actions: Record<string, unknown>[] };
        const badCandidate = {
            ...base,
            actions: [
                ...base.actions,
                {
                    kind: "create",
                    description: "创建登录模块",
                    targetIds: [],
                    source: "explicit",
                    quote: "创建一个公开换算工具",
                },
            ],
        };
        const result = await evaluateIntentSample(sample, async () => badCandidate);
        expect(result.actions.unexpected).toBe(1);
        expect(result.noForbiddenActions).toBe(false);
    });
});
