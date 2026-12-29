import type { Logger } from "pino";
import { z } from "zod";
import type { ModelGateway } from "../agents/model-gateway.js";
import type { BackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    BackgroundJobDuplicateError,
    trackBackgroundModelAttempt,
} from "./background-model-ledger.js";
import { createDefaultModelGateway } from "./orchestration-helpers.js";
import { redactSensitiveToolText } from "./tool-persistence.js";

export interface SemanticSummaryMessage {
    readonly sequence: bigint;
    readonly role: string;
    readonly content: string;
}

const llmSummaryOutputSchema = z.object({
    summaryText: z.string().trim().min(10).max(1600),
    userGoals: z.array(z.string().trim().min(1).max(200)).max(12).default([]),
    confirmedDecisions: z.array(z.string().trim().min(1).max(200)).max(12).default([]),
    rejectedDirections: z.array(z.string().trim().min(1).max(200)).max(8).default([]),
    openQuestions: z.array(z.string().trim().min(1).max(200)).max(8).default([]),
});

const SUMMARY_SYSTEM_PROMPT = [
    "Update the incremental conversation summary for a web app builder session.",
    'Return strict JSON only: {"summaryText":"concise factual summary","userGoals":[],"confirmedDecisions":[],"rejectedDirections":[],"openQuestions":[]}',
    "Never include secrets or unverified assumptions.",
].join("\n");

export function hasSummaryModelConfigured(env?: BackendEnv, gateway?: ModelGateway): boolean {
    if (gateway) return true;
    if (!env) return false;
    const endpoints = JSON.parse(env.AB_MODEL_ENDPOINTS_JSON) as unknown[];
    return (
        env.DEEPSEEK_API_KEY.trim().length > 0 || (Array.isArray(endpoints) && endpoints.length > 0)
    );
}

function parseLlmSummaryJson(raw: string): z.infer<typeof llmSummaryOutputSchema> | null {
    const cleaned = raw
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
        const res = llmSummaryOutputSchema.safeParse(JSON.parse(cleaned.slice(start, end + 1)));
        return res.success ? res.data : null;
    } catch {
        return null;
    }
}

function formatSummaryUserPrompt(rows: readonly SemanticSummaryMessage[], prior: unknown): string {
    const transcript = rows
        .map(
            (r) =>
                `[seq=${r.sequence.toString()} ${r.role}] ${redactSensitiveToolText(r.content).slice(0, 400)}`,
        )
        .join("\n");
    const priorJson = prior
        ? redactSensitiveToolText(JSON.stringify(prior)).slice(0, 1000)
        : "none";
    return `Previous facts: ${priorJson}\n\nNew messages:\n${transcript}`;
}

interface SemanticSummaryDeps {
    readonly db: AppDatabase;
    readonly env?: BackendEnv;
    readonly logger: Logger;
    readonly gateway?: ModelGateway;
}

interface SemanticSummaryInput {
    readonly workspaceId: bigint;
    readonly projectId: bigint;
    readonly projectPublicId: string;
    readonly conversationPublicId: string;
    readonly versionId?: string;
    readonly boundVersionId: bigint | null;
    readonly summaryAnchorId: bigint;
    readonly maxSeq: bigint;
    readonly rows: readonly SemanticSummaryMessage[];
    readonly prior: unknown;
}

export type SemanticSummaryAttemptResult =
    | {
          readonly status: "built";
          readonly summary: { summaryText: string; structuredFacts: Record<string, unknown> };
      }
    | { readonly status: "skip" }
    | { readonly status: "fallback" };

function toSemanticSummaryResult(
    parsed: z.infer<typeof llmSummaryOutputSchema>,
    input: SemanticSummaryInput,
) {
    return {
        summaryText: redactSensitiveToolText(parsed.summaryText),
        structuredFacts: {
            userGoals: parsed.userGoals.map((v) => redactSensitiveToolText(v)),
            confirmedDecisions: parsed.confirmedDecisions.map((v) => redactSensitiveToolText(v)),
            rejectedDirections: parsed.rejectedDirections.map((v) => redactSensitiveToolText(v)),
            openQuestions: parsed.openQuestions.map((v) => redactSensitiveToolText(v)),
            messageCount: input.rows.length,
            versionPublicId: input.versionId ?? null,
            summarySource: "llm",
        },
    };
}

export async function tryBuildSemanticSummary(
    deps: SemanticSummaryDeps,
    input: SemanticSummaryInput,
): Promise<SemanticSummaryAttemptResult> {
    if (!deps.env || !hasSummaryModelConfigured(deps.env, deps.gateway)) {
        return { status: "fallback" };
    }
    const gateway = deps.gateway ?? createDefaultModelGateway(deps.env);
    const versionScope = input.boundVersionId?.toString() ?? "root";
    const backgroundJobKey = `conv_sum:${input.conversationPublicId}:${versionScope}:${input.summaryAnchorId.toString()}:${input.maxSeq.toString()}`;
    try {
        const result = await gateway.complete({
            purpose: "summarization",
            maxOutputTokens: deps.env.AB_BACKGROUND_LLM_MAX_OUTPUT_TOKENS,
            temperature: 0.1,
            messages: [
                { role: "system", content: [{ type: "text", text: SUMMARY_SYSTEM_PROMPT }] },
                {
                    role: "user",
                    content: [
                        { type: "text", text: formatSummaryUserPrompt(input.rows, input.prior) },
                    ],
                },
            ],
            trackAttempt: trackBackgroundModelAttempt({
                db: deps.db,
                env: deps.env,
                workspaceId: input.workspaceId,
                projectId: input.projectId,
                backgroundJobKey,
                operationKind: "conversation_summary",
                skipIfAlreadyRunningOrSucceeded: true,
            }),
        });
        const parsed = parseLlmSummaryJson(result.text);
        return parsed
            ? { status: "built", summary: toSemanticSummaryResult(parsed, input) }
            : { status: "fallback" };
    } catch (err) {
        if (err instanceof BackgroundJobDuplicateError) {
            return { status: "skip" };
        }
        deps.logger.warn(
            { err, project_id: input.projectPublicId, conversation_id: input.conversationPublicId },
            "Semantic conversation summary failed; falling back to deterministic summary",
        );
        return { status: "fallback" };
    }
}
