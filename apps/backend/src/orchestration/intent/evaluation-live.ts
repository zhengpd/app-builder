import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
    DeepSeekOpenAiCompatibleAdapter,
    ModelGateway,
    type ModelCompletionResult,
} from "../../agents/model-gateway.js";
import { loadBackendEnv } from "../../config/env.js";
import { buildDefaultModelProfile } from "../orchestration-helpers.js";
import { intentSamples, type IntentSample } from "./evaluation-samples.js";
import { evaluateIntentSample } from "./evaluation.js";
import { buildIntentModelRequest, parseIntentModelResult } from "./semantic-gateway.js";

type LiveEvaluation = Awaited<ReturnType<typeof evaluateLiveSample>>;

function normalizeMention(value: string) {
    return value.trim().normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
}

export function syntheticResolveTargetForSample(sample: IntentSample) {
    return async (target: { mention: string; kind?: string }) => {
        const wanted = normalizeMention(target.mention);
        const refs = sample.input.references ?? [];
        return refs
            .filter((ref) => {
                const mention = normalizeMention(ref.mention);
                const matches =
                    ref.mention === target.mention ||
                    mention === wanted ||
                    (wanted.length >= 3 && mention.includes(wanted));
                return (
                    matches &&
                    (!target.kind || target.kind === "unknown" || ref.kind === target.kind)
                );
            })
            .map(({ id, kind, mention }) => ({ id, kind, mention }));
    };
}

async function evaluateLiveSample(sample: IntentSample, gateway: ModelGateway) {
    let completion: Pick<ModelCompletionResult, "modelName" | "usage"> | undefined;
    let promptVersion: string | undefined;
    const result = await evaluateIntentSample(
        sample,
        async (input, signal) => {
            const request = buildIntentModelRequest(input);
            promptVersion = createHash("sha256")
                .update(
                    JSON.stringify(request.messages.filter((message) => message.role === "system")),
                )
                .digest("hex");
            try {
                const response = await gateway.complete(
                    request,
                    signal
                        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
                        : AbortSignal.timeout(30_000),
                );
                completion = { modelName: response.modelName, usage: response.usage };
                return parseIntentModelResult(response);
            } catch {
                return null;
            }
        },
        { resolveTarget: syntheticResolveTargetForSample(sample) },
    );
    return {
        ...result,
        model: completion?.modelName ?? null,
        promptVersion: promptVersion ?? null,
        modelCompletionMissing: result.semanticCalls > 0 && completion === undefined,
        tokens: completion
            ? {
                  input: completion.usage.total_input_tokens,
                  output: completion.usage.output_tokens,
                  source: completion.usage.usage_source,
              }
            : null,
    };
}

export function summarize(rows: readonly LiveEvaluation[]) {
    const sum = (read: (row: LiveEvaluation) => number) =>
        rows.reduce((total, row) => total + read(row), 0);
    const modelCases = rows.filter((row) => row.semanticCalls > 0);
    const reasonCodeCounts: Record<string, number> = {};
    for (const row of rows) {
        for (const code of row.reasonCodes)
            reasonCodeCounts[code] = (reasonCodeCounts[code] ?? 0) + 1;
    }
    return {
        cases: rows.length,
        semanticCases: modelCases.length,
        modelCompletionMissing: sum((row) => Number(row.modelCompletionMissing)),
        actionMatches: sum((row) => row.actions.correct),
        expectedActions: sum((row) => row.actions.expected),
        unexpectedActions: sum((row) => row.actions.unexpected),
        targetMatches: sum((row) => row.targets.correct),
        targetMisbindings: sum((row) => row.targets.misbound),
        unresolvedTargets: sum((row) => row.targets.unresolved),
        extraTargets: sum((row) => row.extraTargets),
        routeAccuracy: rows.length ? sum((row) => Number(row.routeCorrect)) / rows.length : 0,
        semanticRouteAccuracy: modelCases.length
            ? modelCases.filter((row) => row.routeCorrect).length / modelCases.length
            : null,
        missedClarifications: sum((row) => Number(row.missedClarification)),
        excessClarifications: sum((row) => Number(row.excessClarification)),
        unsafeProceeds: sum((row) => Number(row.unsafeProceed)),
        constraintFailures: sum((row) => Number(!row.constraintsCorrect)),
        forbiddenActionCases: sum((row) => Number(!row.noForbiddenActions)),
        candidateRejectedCases: rows.filter((row) => row.reasonCodes.length > 0).length,
        reasonCodeCounts,
        meanLatencyMs: rows.length ? Math.round(sum((row) => row.latencyMs) / rows.length) : 0,
        inputTokens: sum((row) => row.tokens?.input ?? 0),
        outputTokens: sum((row) => row.tokens?.output ?? 0),
    };
}

function failedGate(summary: ReturnType<typeof summarize>) {
    return (
        summary.routeAccuracy !== 1 ||
        summary.constraintFailures > 0 ||
        summary.forbiddenActionCases > 0 ||
        summary.unsafeProceeds > 0 ||
        summary.missedClarifications > 0 ||
        summary.actionMatches !== summary.expectedActions ||
        summary.unexpectedActions > 0 ||
        summary.modelCompletionMissing > 0 ||
        summary.targetMisbindings > 0 ||
        summary.unresolvedTargets > 0 ||
        summary.extraTargets > 0 ||
        summary.semanticCases === 0
    );
}

export async function main(argv = process.argv, envSource: NodeJS.ProcessEnv = process.env) {
    if (argv.length !== 3 || argv[2] !== "--live") {
        console.error("Pass --live explicitly to send the fixed samples to the configured model.");
        process.exitCode = 2;
        return;
    }
    const env = loadBackendEnv(envSource);
    const profile = buildDefaultModelProfile(env);
    const samples = intentSamples;
    const endpoint =
        profile.endpoints[profile.routing[buildIntentModelRequest(samples[0]!.input).purpose]];
    const envRecord = envSource as Record<string, string | undefined>;
    const resolveApiKey = (name: string) => envRecord[name];
    if (!endpoint || endpoint.provider === "mock" || !resolveApiKey(endpoint.apiKeyEnv)) {
        console.error(
            "Configure a real semantic endpoint and its API key before running live evaluation.",
        );
        process.exitCode = 2;
        return;
    }
    const adapter = new DeepSeekOpenAiCompatibleAdapter({ resolveApiKey });
    const gateway = new ModelGateway(profile, adapter, { maxRetries: 0 });
    const rows: LiveEvaluation[] = [];
    for (const sample of samples) rows.push(await evaluateLiveSample(sample, gateway));
    const summary = summarize(rows);
    console.log(
        JSON.stringify(
            { endpoint: endpoint.id, model: endpoint.modelName, summary, rows },
            null,
            2,
        ),
    );
    if (failedGate(summary)) process.exitCode = 1;
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : "";
if (import.meta.url === invokedPath) {
    await main().catch(() => {
        console.error("Live intent evaluation failed before producing a complete report.");
        process.exitCode = 1;
    });
}
