import type {
    IntentCandidate,
    IntentInput,
    IntentIR,
    IntentReference,
    IntentTargetKind,
} from "./schema.js";

export type ResolveIntentTarget = (
    target: { mention: string; kind: IntentTargetKind },
    signal?: AbortSignal,
) => Promise<readonly IntentReference[]>;

type CandidateTarget = IntentCandidate["targets"][number];
type ResolvedTarget = IntentIR["targets"][number];
const selection =
    /^(?:选中的?(?:按钮|元素|对象)?|(?:这个|那个|它|此|该)(?:按钮|元素|对象)?|(?:the )?selected(?: (?:button|element))?|this (?:button|element)|that(?: (?:button|element))?|it)$/iu;

function sameMention(left: string, right: string) {
    return (
        left.trim().normalize("NFKC").toLowerCase() === right.trim().normalize("NFKC").toLowerCase()
    );
}

function matchesKind(target: CandidateTarget, ref: IntentReference) {
    return target.kind === "unknown" || ref.kind === target.kind;
}

function fromMatches(
    target: CandidateTarget,
    matches: readonly IntentReference[],
): ResolvedTarget | undefined {
    const fields = { id: target.id, mention: target.mention, kind: target.kind };
    const first = matches[0];
    if (!first) return undefined;
    if (matches.length > 1) return { ...fields, resolution: "ambiguous" };
    return { ...fields, kind: first.kind, resolution: "resolved", reference: first };
}

async function resolveOne(
    input: IntentInput,
    target: CandidateTarget,
    lookup?: ResolveIntentTarget,
    signal?: AbortSignal,
): Promise<ResolvedTarget> {
    const fields = { id: target.id, mention: target.mention, kind: target.kind };
    if (target.expectation === "new") return { ...fields, resolution: "new" };
    const refs = input.references ?? [];
    const explicitlySelected = refs.filter(
        (ref) =>
            ref.selected &&
            matchesKind(target, ref) &&
            (selection.test(target.mention) || sameMention(ref.mention, target.mention)),
    );
    const selected = fromMatches(target, explicitlySelected);
    if (selected) return selected;
    const direct = fromMatches(
        target,
        refs.filter(
            (ref) =>
                matchesKind(target, ref) &&
                (sameMention(ref.mention, target.mention) || ref.id === target.mention),
        ),
    );
    if (direct) return direct;
    if (lookup && input.hasBaseVersion) {
        signal?.throwIfAborted();
        const candidates = await lookup(fields, signal);
        signal?.throwIfAborted();
        const found = fromMatches(
            target,
            candidates.filter((ref) => matchesKind(target, ref)),
        );
        if (found) return found;
    }
    return { ...fields, resolution: "missing" };
}

export async function resolveIntentTargets(
    input: IntentInput,
    targets: readonly CandidateTarget[],
    lookup?: ResolveIntentTarget,
    signal?: AbortSignal,
): Promise<ResolvedTarget[]> {
    const resolved: ResolvedTarget[] = [];
    for (const target of targets) resolved.push(await resolveOne(input, target, lookup, signal));
    return resolved;
}
