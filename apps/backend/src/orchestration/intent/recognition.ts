import { resolveIntentTargets, type ResolveIntentTarget } from "./entity-resolution.js";
import { decideIntent, unsafeFallback } from "./intent-policy.js";
import { recognizeLiteralIntent } from "./literal-rules.js";
import { boundedEvidence, MAX_INTENT_MESSAGE_CHARS } from "./semantic-gateway.js";
import {
    intentCandidateEnvelopeSchema,
    intentCandidateItemSchemas,
    intentDecisionSchema,
    intentIRSchema,
    type IntentCandidate,
    type IntentDecision,
    type IntentInput,
    type IntentIR,
} from "./schema.js";

export type {
    IntentCandidate,
    IntentDecision,
    IntentEvidence,
    IntentInput,
    IntentIR,
    IntentReference,
    IntentTargetKind,
} from "./schema.js";

export type IntentInterpreter = (input: IntentInput, signal?: AbortSignal) => Promise<unknown>;

export interface IntentRecognitionOptions {
    readonly interpret?: IntentInterpreter;
    readonly resolveTarget?: ResolveIntentTarget;
    readonly signal?: AbortSignal;
    readonly approvedConfirmation?: (reason: string) => boolean;
}

const negatedClause =
    /(?:不要|别|禁止|无需|不用|不得|不应|不允许|不能|不可|不想|不打算|请勿|不再|不是|并非|没有|未|不(?:增加|添加|修改|删除|创建|支持))/;
const negatedWriteEn = /(?:do not|don't|never|avoid|should not|must not|no need to|without)\b/iu;
const writeKinds = new Set(["create", "add", "modify", "remove", "repair"]);
// Only user-explicit durable memories enter confirmedKinds; model_inferred memories and
// conversation summaries remain non-confirmed context ([intent-recognition.md](spec/code/intent-recognition.md#输入与识别)).
const confirmedKinds = new Set([
    "plan",
    "requirement",
    "acceptance",
    "memory_explicit",
    "steer",
    "clarification",
]);
const positiveWritePredicate =
    /(?:创建|新建|做(?:一个|一款)?|构建|添加|增加|新增|加上|加个|实现|修改|更改|改成|改为|只改|调整|设为|设置|换成|更新|只能|只有)|(?:\b(?:require|create|build|make|add|tune|adjust|modify|change|update|set)\b)/iu;
const actionPredicates: Record<string, RegExp> = {
    create: positiveWritePredicate,
    add: positiveWritePredicate,
    modify: positiveWritePredicate,
    remove: /删除|移除|删掉|去掉|\b(?:remove|delete)\b/iu,
    repair: /修复|修理|\b(?:fix|repair)\b/iu,
};

function hasNegationInClause(before: string, quote: string, after: string): boolean {
    const clauseBefore = before.split(/[，,。.;；!！?？\n]/u).pop() ?? "";
    const clauseAfter = after.split(/[，,。.;；!！?？\n]/u)[0] ?? "";
    const clause = clauseBefore + quote + clauseAfter;
    return negatedClause.test(clause) || negatedWriteEn.test(clause);
}

function isQuestionNounQuote(message: string, quote: string): boolean {
    const offset = message.indexOf(quote);
    if (offset < 0) return false;
    const before =
        message
            .slice(0, offset)
            .split(/[，。；,.!?;！？\n]/u)
            .pop() ?? "";
    const after = message.slice(offset + quote.length).split(/[，。；,.!?;！？\n]/u)[0] ?? "";
    const clause = before + quote + after;
    if (!/[？?]|为什么|为何|怎么|怎样|如何|是否|吗|呢|\bwhy\b|\bhow\b|\bwhat\b/iu.test(clause)) {
        return false;
    }
    return !/(?:请|帮我)(?:修改|改成|添加|删除|实现)|改成|改为|\b(?:please\s+)?(?:add|change|update|modify|create|delete|remove|build|implement)\b/iu.test(
        quote,
    );
}

function hasValidWriteQuote(message: string, action: IntentCandidate["actions"][number]): boolean {
    const quote = action.quote;
    if (!quote || !message.includes(quote) || negatedClause.test(quote)) return false;
    if (action.kind !== "create" && !actionPredicates[action.kind]?.test(quote)) return false;
    let offset = message.indexOf(quote);
    while (offset !== -1) {
        if (
            !hasNegationInClause(
                message.slice(0, offset),
                quote,
                message.slice(offset + quote.length),
            ) &&
            !isQuestionNounQuote(message, quote)
        ) {
            return true;
        }
        offset = message.indexOf(quote, offset + quote.length);
    }
    return false;
}

interface SanitizedCandidate {
    candidate: IntentCandidate;
    hasRejectedCritical: boolean;
    reasonCodes: string[];
}

function targetMentionAllowed(
    input: IntentInput,
    evidence: ReturnType<typeof boundedEvidence>,
    mention: string,
): boolean {
    return (
        input.message.includes(mention) ||
        evidence.some(({ text }) => text.includes(mention)) ||
        Boolean(input.references?.some((item) => item.mention === mention))
    );
}

function parseTargets(input: IntentInput, raw: readonly unknown[]) {
    const evidence = boundedEvidence(input);
    const targets: IntentCandidate["targets"] = [];
    const invalidIds = new Set<string>();
    for (const item of raw) {
        const parsed = intentCandidateItemSchemas.target.safeParse(item);
        if (!parsed.success) {
            const id = (item as { id?: unknown })?.id;
            if (typeof id === "string") invalidIds.add(id);
            continue;
        }
        if (!targetMentionAllowed(input, evidence, parsed.data.mention)) {
            invalidIds.add(parsed.data.id);
            continue;
        }
        targets.push(parsed.data);
    }
    const ids = targets.map(({ id }) => id);
    return { targets, invalidIds, unique: new Set(ids).size === ids.length };
}

function parseActions(
    raw: readonly unknown[],
    message: string,
    targetIds: Set<string>,
    invalidTargetIds: Set<string>,
) {
    const actions: IntentCandidate["actions"] = [];
    const reasons = new Set<string>();
    let hasRejectedWrite = false;
    for (const item of raw) {
        const parsed = intentCandidateItemSchemas.action.safeParse(item);
        if (!parsed.success) return undefined;
        const action = parsed.data;
        const badLink = action.targetIds.some(
            (id) => invalidTargetIds.has(id) || !targetIds.has(id),
        );
        if (action.source === "explicit" && (!action.quote || !message.includes(action.quote))) {
            hasRejectedWrite = true;
            reasons.add("quote_mismatch");
            continue;
        }
        if (writeKinds.has(action.kind) && (!hasValidWriteQuote(message, action) || badLink)) {
            hasRejectedWrite = true;
            reasons.add(badLink ? "target_link_invalid" : "write_evidence_invalid");
            continue;
        }
        actions.push({ ...action, targetIds: action.targetIds.filter((id) => targetIds.has(id)) });
    }
    return { actions, hasRejectedWrite, reasonCodes: [...reasons] };
}

function parseConstraints(raw: readonly unknown[], message: string) {
    const constraints: IntentCandidate["constraints"] = [];
    let hasRejectedCritical = false;
    for (const item of raw) {
        const parsed = intentCandidateItemSchemas.constraint.safeParse(item);
        const valid =
            parsed.success &&
            (parsed.data.source !== "explicit" ||
                Boolean(parsed.data.quote && message.includes(parsed.data.quote)));
        if (valid) constraints.push(parsed.data);
        else if (!parsed.success || parsed.data.source === "explicit") hasRejectedCritical = true;
    }
    return { constraints, hasRejectedCritical };
}

function sanitizeCandidate(input: IntentInput, result: unknown): SanitizedCandidate | undefined {
    const envelope = intentCandidateEnvelopeSchema.safeParse(result);
    if (!envelope.success) return undefined;
    const raw = envelope.data;
    const targetResult = parseTargets(input, raw.targets);
    if (!targetResult.unique) return undefined;
    const actions = parseActions(
        raw.actions,
        input.message,
        new Set(targetResult.targets.map((t) => t.id)),
        targetResult.invalidIds,
    );
    if (!actions) return undefined;
    const constraints = parseConstraints(raw.constraints, input.message);
    const ambiguities = raw.ambiguities.flatMap((item) => {
        const parsed = intentCandidateItemSchemas.ambiguity.safeParse(item);
        return parsed.success ? [parsed.data] : [];
    });
    const conflicts = (raw.conflicts ?? []).flatMap((item) => {
        const parsed = intentCandidateItemSchemas.conflict.safeParse(item);
        return parsed.success ? [parsed.data] : [];
    });
    if ((raw.conflicts?.length ?? 0) !== conflicts.length || !conflictsAreValid(input, conflicts)) {
        return undefined;
    }
    return {
        candidate: {
            goal: raw.goal,
            actions: actions.actions,
            targets: targetResult.targets,
            constraints: constraints.constraints,
            ambiguities,
            ...(conflicts.length ? { conflicts } : {}),
        },
        hasRejectedCritical: actions.hasRejectedWrite || constraints.hasRejectedCritical,
        reasonCodes: [
            ...new Set([
                ...actions.reasonCodes,
                ...(constraints.hasRejectedCritical ? ["constraint_evidence_invalid"] : []),
            ]),
        ],
    };
}

function conflictsAreValid(input: IntentInput, conflicts: IntentCandidate["conflicts"]): boolean {
    const evidence = boundedEvidence(input);
    return (conflicts ?? []).every((conflict) => {
        const existing = evidence[conflict.evidenceIndex];
        return Boolean(
            existing &&
            confirmedKinds.has(existing.kind) &&
            input.message.includes(conflict.quote) &&
            existing.text.includes(conflict.evidenceQuote),
        );
    });
}

function confirmedConstraints(input: IntentInput): IntentIR["constraints"] {
    return boundedEvidence(input).flatMap(({ kind, text }, index) => {
        const description = text.trim();
        if (!description || !confirmedKinds.has(kind) || kind === "plan") return [];
        return [
            {
                source: "confirmed" as const,
                kind: "require" as const,
                description: description.slice(0, 600),
                targetIds: [],
                evidence: { kind, index, quote: description.slice(0, 600) },
            },
        ];
    });
}

function unavailable(input: IntentInput, reasonCode = "interpretation_unavailable") {
    return {
        conflictQuotes: [],
        reasonCodes: [reasonCode],
        ir: intentIRSchema.parse({
            goal: input.message.trim().slice(0, 600) || "明确当前请求",
            actions: [],
            targets: [],
            constraints: [],
            ambiguities: [],
        }),
        decision: unsafeFallback(input),
    };
}

// Contract: [混合式意图识别 V1](spec/code/intent-recognition.md).
function tooLongIntent(input: IntentInput) {
    return {
        conflictQuotes: [],
        reasonCodes: ["input_too_long"],
        ir: intentIRSchema.parse({
            goal: input.message.trim().slice(0, 600) || "明确当前请求",
            actions: [],
            targets: [],
            constraints: [],
            ambiguities: [],
        }),
        decision: {
            outcome: "blocked",
            reason: /\p{Script=Han}/u.test(input.message)
                ? "请求内容过长，请缩短到 20000 字符以内或拆分后重试。"
                : "The request is too long. Shorten it to at most 20,000 characters or split it.",
        } satisfies IntentDecision,
    };
}

export async function recognizeIntent(
    input: IntentInput,
    options: IntentRecognitionOptions = {},
): Promise<{
    ir: IntentIR;
    decision: IntentDecision;
    conflictQuotes: string[];
    reasonCodes: string[];
}> {
    options.signal?.throwIfAborted();
    if (input.message.length > MAX_INTENT_MESSAGE_CHARS) return tooLongIntent(input);
    if (!input.message.trim()) return unavailable(input);
    const literal = recognizeLiteralIntent(input);
    const interpretation = literal ?? (await options.interpret?.(input, options.signal));
    options.signal?.throwIfAborted();
    const sanitized = sanitizeCandidate(input, interpretation);
    if (!sanitized) return unavailable(input);
    const targets = await resolveIntentTargets(
        input,
        sanitized.candidate.targets,
        options.resolveTarget,
        options.signal,
    );
    options.signal?.throwIfAborted();
    const ir = intentIRSchema.safeParse({
        goal: sanitized.candidate.goal,
        actions: sanitized.candidate.actions,
        targets,
        constraints: [
            ...sanitized.candidate.constraints,
            ...confirmedConstraints(input).slice(0, 24 - sanitized.candidate.constraints.length),
        ],
        ambiguities: sanitized.candidate.ambiguities,
    });
    if (!ir.success) return unavailable(input, "ir_reference_invalid");
    const candidate = { ...sanitized.candidate, targets: sanitized.candidate.targets };
    return {
        ir: ir.data,
        conflictQuotes: sanitized.candidate.conflicts?.map((item) => item.quote) ?? [],
        reasonCodes: sanitized.reasonCodes,
        decision: intentDecisionSchema.parse(
            sanitized.hasRejectedCritical
                ? unsafeFallback(input)
                : decideIntent(input, ir.data, candidate, options.approvedConfirmation),
        ),
    };
}
