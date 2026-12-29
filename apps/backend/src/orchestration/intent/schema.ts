import { z } from "zod";

const text = z.string().trim().min(1).max(600);
const localId = z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/);
const targetIds = z.array(localId).max(12);
const targetKind = z.enum([
    "page",
    "element",
    "feature",
    "entity",
    "field",
    "permission",
    "resource",
    "requirement",
    "unknown",
]);
const actionKind = z.enum([
    "create",
    "add",
    "modify",
    "remove",
    "explain",
    "plan",
    "diagnose",
    "repair",
]);
const constraintKind = z.enum(["preserve", "forbid", "require", "limit"]);
const actionFields = { kind: actionKind, description: text, targetIds };
const constraintFields = { kind: constraintKind, description: text, targetIds };
const targetFields = { id: localId, mention: text, kind: targetKind };
const modelSource = z.enum(["explicit", "inferred"]);
const ambiguity = z.object({ description: text, targetIds, impact: text }).strict();
const reference = z
    .object({
        id: z.string().min(1).max(200),
        kind: targetKind,
        mention: text,
        selected: z.boolean().optional(),
        locality: z.enum(["isolated", "shared", "unknown"]).optional(),
    })
    .strict();
const evidenceKind = z.enum([
    "plan",
    "requirement",
    "acceptance",
    "memory_explicit",
    "memory_inferred",
    "summary",
    "history",
    "steer",
    "clarification",
]);
const evidenceOrigin = z
    .object({ kind: evidenceKind, index: z.number().int().nonnegative(), quote: text })
    .strict();
const irTargetSchema = z.discriminatedUnion("resolution", [
    z.object({ ...targetFields, resolution: z.literal("resolved"), reference }).strict(),
    z.object({ ...targetFields, resolution: z.literal("ambiguous") }).strict(),
    z.object({ ...targetFields, resolution: z.literal("missing") }).strict(),
    z.object({ ...targetFields, resolution: z.literal("new") }).strict(),
]);
const conflict = z
    .object({
        description: text,
        quote: text,
        evidenceIndex: z.number().int().min(0).max(23),
        evidenceQuote: text,
    })
    .strict();

function checkReferences(
    data: {
        targets: { id: string }[];
        actions: { targetIds: string[] }[];
        constraints: { targetIds: string[] }[];
        ambiguities: { targetIds: string[] }[];
    },
    ctx: z.RefinementCtx,
) {
    const ids = new Set(data.targets.map((target) => target.id));
    if (ids.size !== data.targets.length) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["targets"],
            message: "Duplicate target IDs.",
        });
    }
    for (const key of ["actions", "constraints", "ambiguities"] as const) {
        data[key].forEach(({ targetIds }, index) => {
            if (
                new Set(targetIds).size !== targetIds.length ||
                targetIds.some((id) => !ids.has(id))
            ) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: [key, index, "targetIds"],
                    message: "Invalid target references.",
                });
            }
        });
    }
}

export const intentCandidateSchema = z
    .object({
        goal: text,
        actions: z
            .array(
                z.object({ ...actionFields, source: modelSource, quote: text.optional() }).strict(),
            )
            .min(1)
            .max(12),
        targets: z
            .array(
                z
                    .object({
                        ...targetFields,
                        expectation: z.enum(["existing", "new", "unspecified"]),
                    })
                    .strict(),
            )
            .max(12),
        constraints: z
            .array(
                z
                    .object({ ...constraintFields, source: modelSource, quote: text.optional() })
                    .strict(),
            )
            .max(16),
        ambiguities: z.array(ambiguity).max(12),
        conflicts: z.array(conflict).max(8).optional(),
    })
    .strict()
    .superRefine(checkReferences);

export const intentIRSchema = z
    .object({
        goal: text,
        actions: z
            .array(
                z.object({ ...actionFields, source: modelSource, quote: text.optional() }).strict(),
            )
            .max(12),
        targets: z.array(irTargetSchema).max(12),
        constraints: z
            .array(
                z
                    .object({
                        ...constraintFields,
                        source: z.enum(["explicit", "confirmed", "inferred"]),
                        quote: text.optional(),
                        evidence: evidenceOrigin.optional(),
                    })
                    .strict(),
            )
            .max(24),
        ambiguities: z.array(ambiguity).max(12),
    })
    .strict()
    .superRefine(checkReferences);

export const intentDecisionSchema = z.discriminatedUnion("outcome", [
    z.object({ outcome: z.literal("clarify"), questions: z.array(text).min(1).max(12) }).strict(),
    z.object({ outcome: z.literal("confirm"), reason: text }).strict(),
    z.object({ outcome: z.literal("blocked"), reason: text }).strict(),
    z
        .object({
            outcome: z.literal("proceed"),
            route: z.enum([
                "explain_only",
                "plan_only",
                "design_preview",
                "micro_edit",
                "feature_iteration",
                "greenfield_fullstack",
            ]),
        })
        .strict(),
]);

export const intentCandidateEnvelopeSchema = z
    .object({
        goal: text,
        actions: z.array(z.unknown()).min(1).max(12),
        targets: z.array(z.unknown()).max(12),
        constraints: z.array(z.unknown()).max(16),
        ambiguities: z.array(z.unknown()).max(12),
        conflicts: z.array(z.unknown()).max(8).optional(),
    })
    .strict();

export const intentCandidateItemSchemas = {
    action: z.object({ ...actionFields, source: modelSource, quote: text.optional() }).strict(),
    target: z
        .object({
            ...targetFields,
            expectation: z.enum(["existing", "new", "unspecified"]),
        })
        .strict(),
    constraint: z
        .object({ ...constraintFields, source: modelSource, quote: text.optional() })
        .strict(),
    ambiguity,
    conflict,
};

export type IntentCandidate = z.infer<typeof intentCandidateSchema>;
export type IntentIR = z.infer<typeof intentIRSchema>;
export type IntentDecision = z.infer<typeof intentDecisionSchema>;
export type IntentReference = z.infer<typeof reference>;
export type IntentTargetKind = z.infer<typeof targetKind>;
export type IntentEvidence = {
    kind: z.infer<typeof evidenceKind>;
    text: string;
    question?: string;
    answer?: string;
};

export interface IntentInput {
    readonly message: string;
    readonly latestInstruction?: string;
    readonly mode: "plan" | "build";
    readonly hasBaseVersion: boolean;
    readonly references?: readonly IntentReference[];
    readonly evidence?: readonly IntentEvidence[];
}
