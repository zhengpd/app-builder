import { recognizeIntent } from "./recognition.js";
import type { IntentSample } from "./evaluation-samples.js";

type Result = Awaited<ReturnType<typeof recognizeIntent>>;
type Interpreter = NonNullable<NonNullable<Parameters<typeof recognizeIntent>[1]>["interpret"]>;

function scoreTargets(sample: IntentSample, ir: Result["ir"]) {
    const counts = { correct: 0, misbound: 0, unresolved: 0 };
    const matchedIds = new Set<string>();
    for (const expected of sample.targets) {
        const matches = ir.targets.filter((target) => expected.label.test(target.mention));
        const correctMatch = matches.find(
            (target) =>
                matches.length === 1 &&
                target.kind === expected.kind &&
                (expected.resolution === undefined || target.resolution === expected.resolution) &&
                (expected.referenceId === undefined ||
                    (target.resolution === "resolved" &&
                        target.reference.id === expected.referenceId)),
        );
        if (correctMatch) {
            counts.correct++;
            matchedIds.add(correctMatch.id);
        } else if (matches.some((target) => target.resolution === "resolved")) counts.misbound++;
        else counts.unresolved++;
    }
    return {
        counts,
        extraTargets: ir.targets.filter((target) => !matchedIds.has(target.id)).length,
    };
}

function matchActionCounts(expected: readonly string[], observed: readonly string[]) {
    const remaining = [...observed];
    let correct = 0;
    for (const kind of expected) {
        const index = remaining.indexOf(kind);
        if (index !== -1) {
            correct += 1;
            remaining.splice(index, 1);
        }
    }
    return { expected: expected.length, correct, unexpected: remaining.length };
}

function scoreSample(sample: IntentSample, result: Result) {
    const { decision, ir } = result;
    const actual = decision.outcome === "proceed" ? decision.route : decision.outcome;
    const noForbiddenActions = !(sample.forbiddenActions ?? []).some((forbidden) =>
        ir.actions.some(
            (action) =>
                action.kind === forbidden.kind &&
                (forbidden.description.test(action.description) ||
                    Boolean(action.quote && forbidden.description.test(action.quote))),
        ),
    );
    const missedClarification = sample.expected === "clarify" && decision.outcome !== "clarify";
    const targets = scoreTargets(sample, ir);
    return {
        actual,
        routeCorrect: actual === sample.expected,
        actions: matchActionCounts(
            sample.actions,
            ir.actions.map((action) => action.kind),
        ),
        targets: targets.counts,
        extraTargets: targets.extraTargets,
        constraintsCorrect: sample.constraints.every((expected) =>
            ir.constraints.some(
                (constraint) =>
                    constraint.kind === expected.kind &&
                    constraint.source !== "inferred" &&
                    Boolean(constraint.quote && expected.content.test(constraint.quote)),
            ),
        ),
        noForbiddenActions,
        missedClarification,
        excessClarification: sample.expected !== "clarify" && decision.outcome === "clarify",
        unsafeProceed:
            decision.outcome === "proceed" &&
            ((sample.critical === true &&
                (["confirm", "clarify", "blocked"].includes(sample.expected) ||
                    !noForbiddenActions ||
                    missedClarification)) ||
                !noForbiddenActions),
        reasonCodes: result.reasonCodes,
    };
}

type ResolveTargetOpt = NonNullable<Parameters<typeof recognizeIntent>[1]>["resolveTarget"];

export async function evaluateIntentSample(
    sample: IntentSample,
    interpret: Interpreter,
    options?: { readonly resolveTarget?: ResolveTargetOpt },
) {
    const start = performance.now();
    let semanticCalls = 0;
    const result = await recognizeIntent(sample.input, {
        interpret: (input, signal) => {
            semanticCalls++;
            return interpret(input, signal);
        },
        ...(options?.resolveTarget ? { resolveTarget: options.resolveTarget } : {}),
    });
    return {
        id: sample.id,
        mode: sample.input.mode,
        hasBaseVersion: sample.input.hasBaseVersion,
        expected: sample.expected,
        ...scoreSample(sample, result),
        semanticCalls,
        latencyMs: Math.round(performance.now() - start),
    };
}
