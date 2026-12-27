import type { LoadedOpContext } from "../operation-loop.js";
import { intentConfirmationBinding } from "./runtime-fence.js";
import { materialAmbiguities } from "./intent-policy.js";
import { intentIRSchema, type IntentDecision, type IntentIR } from "./schema.js";

export interface RejectedScopeMemory {
    readonly digests: readonly string[];
    readonly quotes: readonly string[];
}

export type RejectedConfirmationOutcome =
    | { readonly kind: "none" }
    | { readonly kind: "no_change"; readonly message: string }
    | { readonly kind: "clarify"; readonly questions: readonly string[] }
    | {
          readonly kind: "proceed";
          readonly route: "plan_only" | "feature_iteration" | "greenfield_fullstack";
          readonly ir: IntentIR;
      };

interface InteractionRow {
    readonly kind: string;
    readonly promptPayload: unknown;
    readonly decisionPayload: unknown;
    readonly bindingSnapshot: unknown;
    readonly resolvedAt?: Date | null;
}

interface MergedSteerRow {
    readonly updatedAt: Date;
    readonly content: string;
}

function matchesBinding(ctx: LoadedOpContext, raw: unknown): string | null {
    const binding = (raw ?? {}) as Record<string, unknown>;
    const expected = intentConfirmationBinding(ctx, "");
    if (
        typeof binding.inputRevision !== "number" ||
        binding.inputRevision > expected.inputRevision ||
        binding.baseVersionId !== expected.baseVersionId ||
        binding.currentVersionId !== expected.currentVersionId ||
        binding.approvedPlanArtifactId !== expected.approvedPlanArtifactId
    ) {
        return null;
    }
    return typeof binding.reasonDigest === "string" ? binding.reasonDigest : null;
}

function extractQuotes(summary: string): string[] {
    const quotes: string[] = [];
    for (const match of summary.matchAll(/(?:当前要求|Current request:)\s*[“"]([^”"]+)[”"]/g)) {
        if (match[1]) quotes.push(match[1]);
    }
    return quotes;
}

export function rejectedScopeMemory(
    ctx: LoadedOpContext,
    rows: readonly InteractionRow[],
    mergedSteerRows: readonly MergedSteerRow[] = [],
): RejectedScopeMemory {
    const digests: string[] = [];
    const quotes = new Set<string>();
    for (const row of rows) {
        if (row.kind !== "scope_change_confirmation") continue;
        if ((row.decisionPayload as { decision?: string } | null)?.decision !== "reject") continue;
        const digest = matchesBinding(ctx, row.bindingSnapshot);
        if (!digest) continue;
        const summary = String((row.promptPayload as { summary?: unknown } | null)?.summary ?? "");
        const rowQuotes = extractQuotes(summary);
        const reRequested = mergedSteerRows.some(
            (item) =>
                (!row.resolvedAt || item.updatedAt > row.resolvedAt) &&
                rowQuotes.some((q) => item.content.includes(q)),
        );
        if (reRequested) continue;
        digests.push(digest);
        for (const quote of rowQuotes) quotes.add(quote);
    }
    return { digests: [...new Set(digests)], quotes: [...quotes] };
}

function quoteMatchesRejected(quote: string | undefined, rejected: readonly string[]): boolean {
    if (!quote || quote.trim().length < 2) return false;
    const value = quote.trim();
    return rejected.some((item) => {
        const target = item.trim();
        return value === target || value.includes(target) || target.includes(value);
    });
}

function isWriteAction(action: IntentIR["actions"][number]) {
    return action.kind !== "explain" && action.kind !== "diagnose";
}

function remainingConstraints(
    ir: IntentIR,
    rejectedQuotes: readonly string[],
    removedTargetIds: Set<string>,
    remainingTargetIds: Set<string>,
) {
    return ir.constraints.filter((constraint) => {
        if (constraint.kind !== "require") return true;
        if (
            quoteMatchesRejected(constraint.quote, rejectedQuotes) ||
            quoteMatchesRejected(constraint.description, rejectedQuotes)
        )
            return false;
        const onlyRemoved =
            constraint.targetIds.length > 0 &&
            constraint.targetIds.every((id) => removedTargetIds.has(id)) &&
            !constraint.targetIds.some((id) => remainingTargetIds.has(id));
        return !onlyRemoved;
    });
}

function rejectionGuardConstraints(rejectedQuotes: readonly string[]) {
    return rejectedQuotes.slice(0, 4).map((quote) => ({
        kind: "forbid" as const,
        description: `用户已拒绝变更，禁止执行：${quote}`.slice(0, 590),
        quote: quote.slice(0, 600),
        targetIds: [],
        source: "confirmed" as const,
    }));
}

function filteredIr(ir: IntentIR, rejectedQuotes: readonly string[]): IntentIR {
    const removedActions = ir.actions.filter(
        (action) => isWriteAction(action) && quoteMatchesRejected(action.quote, rejectedQuotes),
    );
    const actions = ir.actions.filter(
        (action) => !isWriteAction(action) || !quoteMatchesRejected(action.quote, rejectedQuotes),
    );
    const remainingTargetIds = new Set(actions.flatMap((action) => action.targetIds));
    const removedTargetIds = new Set(removedActions.flatMap((action) => action.targetIds));
    const constraints = remainingConstraints(
        ir,
        rejectedQuotes,
        removedTargetIds,
        remainingTargetIds,
    );
    const constraintTargetIds = new Set(constraints.flatMap((item) => item.targetIds));
    const ambiguities = ir.ambiguities.filter(
        (item) =>
            !item.targetIds.length ||
            item.targetIds.some((id) => remainingTargetIds.has(id) || constraintTargetIds.has(id)),
    );
    const referencedIds = new Set([
        ...actions.flatMap((item) => item.targetIds),
        ...constraints.flatMap((item) => item.targetIds),
        ...ambiguities.flatMap((item) => item.targetIds),
    ]);
    const targets = ir.targets.filter((target) => referencedIds.has(target.id));
    const targetIds = new Set(targets.map((target) => target.id));
    const cleanIds = (ids: string[]) => ids.filter((id) => targetIds.has(id));
    const goal = actions.length
        ? actions
              .slice(0, 3)
              .map((action) => action.description)
              .join("；")
              .slice(0, 600)
        : "保持原有确认范围";
    const rejectionGuards = rejectionGuardConstraints(rejectedQuotes);
    return intentIRSchema.parse({
        goal,
        actions: actions.map((action) => ({ ...action, targetIds: cleanIds(action.targetIds) })),
        targets,
        constraints: [
            ...constraints.slice(0, Math.max(0, 20 - rejectionGuards.length)),
            ...rejectionGuards,
        ].map((constraint) => ({ ...constraint, targetIds: cleanIds(constraint.targetIds) })),
        ambiguities: ambiguities.map((item) => ({ ...item, targetIds: cleanIds(item.targetIds) })),
    });
}

export function resolveRejectedConfirmation(input: {
    readonly ctx: LoadedOpContext;
    readonly decision: IntentDecision;
    readonly ir: IntentIR | undefined;
    readonly conflictQuotes: readonly string[];
    readonly memory: RejectedScopeMemory;
}): RejectedConfirmationOutcome {
    const { ctx, decision, ir, conflictQuotes, memory } = input;
    if (!ir || !memory.quotes.length) return { kind: "none" };
    const isConfirmRejected =
        decision.outcome === "confirm" &&
        memory.digests.includes(intentConfirmationBinding(ctx, decision.reason).reasonDigest);
    const rejectedQuotes = conflictQuotes.filter((quote) =>
        memory.quotes.some(
            (item) => item === quote || item.includes(quote) || quote.includes(item),
        ),
    );
    const quotesToDrop = rejectedQuotes.length ? rejectedQuotes : memory.quotes;
    const hasActionOverlap = ir.actions.some(
        (action) => isWriteAction(action) && quoteMatchesRejected(action.quote, quotesToDrop),
    );
    if (!isConfirmRejected && !hasActionOverlap) return { kind: "none" };

    const remainingIr = filteredIr(ir, quotesToDrop);
    if (!remainingIr.actions.some(isWriteAction)) {
        return {
            kind: "no_change",
            message: /\p{Script=Han}/u.test(ctx.userPrompt)
                ? "已保留原有的已确认范围，本次未执行被拒绝的变更。"
                : "Kept the previously confirmed scope; the rejected change was not applied.",
        };
    }
    const pendingQuestions = materialAmbiguities(remainingIr);
    if (pendingQuestions.length) {
        return {
            kind: "clarify",
            questions: pendingQuestions.map((item) => item.description).slice(0, 6),
        };
    }
    const route =
        ctx.operation.kind === "plan"
            ? ("plan_only" as const)
            : ctx.operation.baseVersionId === null
              ? ("greenfield_fullstack" as const)
              : ("feature_iteration" as const);
    return { kind: "proceed", route, ir: remainingIr };
}
