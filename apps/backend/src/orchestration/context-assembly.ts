import { and, asc, desc, eq, exists, gt, inArray, isNull, or } from "drizzle-orm";
import { visualEditRefSchema, type AgentRole, type SubmitMode } from "@app-builder/contracts";
import {
    computeEffectiveBudget,
    reconstructColdResumeContext,
} from "../agents/context-compactor.js";
import { collectVersionLineageBigInts } from "../domains/memory/lineage-helper.js";
import {
    computeMemoryTokenBudget,
    projectMemoriesForContext,
    selectMemoriesForIntent,
} from "../domains/memory/memory-projection.js";
import { loadLineageEffectiveMemories } from "../domains/memory/memory-service.js";
import { estimateOpenAiInputTokens } from "../agents/model-adapters.js";
import type {
    ModelEndpointConfig,
    UnifiedMessage,
    UnifiedMessagePart,
} from "../agents/model-gateway.js";
import {
    assembleAgentPrompt,
    type SkillId,
    type VisualEditSourceRef,
} from "../agents/prompt-assembler.js";
import { AppError } from "../domains/errors.js";
import type { BackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    acceptanceCriteria,
    assets,
    artifacts,
    conversationSummaries,
    messageAssets,
    messages,
    operationInstructions,
    operationInteractions,
    projectOperations,
    projectRequirements,
    projectVersions,
} from "../infrastructure/db/schema/index.js";
import type { SandboxFileEntry } from "../infrastructure/sandbox/sandbox-provider.js";
import {
    createLocalObjectStore,
    type ObjectStore,
} from "../infrastructure/storage/local-object-store.js";
import {
    buildEffectiveMessage,
    isEffectiveMessage,
    isEffectiveSummary,
} from "./effective-input.js";
import type { IntentEvidence, IntentIR, IntentReference } from "./intent/schema.js";
import { detectNeededSkills } from "./context-compaction-helper.js";
import { buildDefaultModelProfile } from "./orchestration-helpers.js";
import { buildToolSchemas } from "./tool-executor.js";

export {
    detectNeededSkills,
    shouldCompactLoopContext,
    type LoopCompactionState,
} from "./context-compaction-helper.js";

export interface ContextAssemblyOpInput {
    readonly project: {
        readonly id: bigint;
        readonly publicId: string;
        readonly workspaceId?: bigint;
    };
    readonly operation: {
        readonly id: bigint;
        readonly baseVersionId: bigint | null;
        readonly inputRevision?: number;
    };
    readonly run: {
        readonly inputMessageId: bigint;
        readonly approvedPlanArtifactId?: bigint | null;
        readonly approvedDesignArtifactId?: bigint | null;
    };
    readonly conversation: { readonly id: bigint };
    readonly userPrompt: string;
}

export interface AssembledInitialContext {
    readonly messagesList: UnifiedMessage[];
    readonly baseMessages: readonly UnifiedMessage[];
    readonly dynamicTailHints: readonly string[];
    readonly webAssetFiles: SandboxFileEntry[];
    readonly activeSkills: readonly SkillId[];
    readonly contextWindowTokens: number;
    readonly prefixDigest: string;
    readonly hasAnsweredClarification: boolean;
    readonly enableMemoryQuery: boolean;
    readonly memoryOverflowCount: number;
}

export function appendDynamicTailHints(
    messagesList: readonly UnifiedMessage[],
    hints: readonly string[],
): UnifiedMessage[] {
    if (hints.length === 0) return [...messagesList];
    return [
        ...messagesList,
        {
            role: "user",
            preserveInContext: true,
            content: [{ type: "text", text: hints.join("\n") }],
        },
    ];
}

function isDerivedHintText(text: string): boolean {
    return (
        text.startsWith("[User Clarification Answer] Q: ") ||
        text.startsWith("[Plan Approved by User]")
    );
}

function stripDerivedHintBlocks(messages: readonly UnifiedMessage[]): UnifiedMessage[] {
    return messages.flatMap((message) => {
        const content = message.content.filter(
            (part) => !(part.type === "text" && isDerivedHintText(part.text)),
        );
        return content.length > 0 ? [{ ...message, content }] : [];
    });
}

export function buildWorkspaceResumeMessages(input: {
    systemMessages: readonly UnifiedMessage[];
    baseNonSystem: readonly UnifiedMessage[];
    recovered: readonly UnifiedMessage[];
    notes: readonly string[];
    dynamicTailHints: readonly string[];
    supplementalMessages?: readonly UnifiedMessage[];
    mergedSteerTexts?: readonly string[];
}): UnifiedMessage[] {
    const body = stripDerivedHintBlocks(
        input.recovered.length > 0 ? input.recovered : input.baseNonSystem,
    );
    const steerMessages: UnifiedMessage[] = (input.mergedSteerTexts ?? []).map((text) => ({
        role: "user",
        preserveInContext: true,
        content: [{ type: "text", text }],
    }));
    const resumeText = [
        "The workspace contains saved edits from this operation. Inspect the current files and verify progress before continuing.",
        ...(input.notes.length > 0
            ? [
                  `Previous working notes. Verify with the current workspace:\n${input.notes.join("\n")}`,
              ]
            : []),
    ].join("\n\n");
    return appendDynamicTailHints(
        [
            ...input.systemMessages,
            ...body,
            ...steerMessages,
            ...(input.supplementalMessages ?? []),
            { role: "user", content: [{ type: "text", text: resumeText }] },
        ],
        input.dynamicTailHints,
    );
}

async function collectVersionLineageIds(
    db: AppDatabase,
    projectId: bigint,
    baseVersionId: bigint | null,
): Promise<string[]> {
    const lineage = await collectVersionLineageBigInts(db, projectId, baseVersionId);
    return lineage.map((id) => id.toString());
}

function sanitizeAssetFilename(raw: string, fallbackId: string): string {
    const base = raw.split(/[\\/]/).pop() ?? "";
    const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
    return cleaned || `asset-${fallbackId}.bin`;
}

async function buildAttachmentPart(
    row: {
        readonly usageKind: string;
        readonly publicId: string;
        readonly source: string;
        readonly mimeType: string;
        readonly originalFilename: string;
        readonly storageKey: string;
        readonly sha256: string;
    },
    objectStore: ObjectStore,
    options: {
        readonly supportsVision: boolean;
        readonly confirmedScreenshotDigests: ReadonlySet<string>;
    },
    webAssetFiles: SandboxFileEntry[],
): Promise<UnifiedMessagePart | null> {
    if (
        row.source === "preview_screenshot" &&
        !options.confirmedScreenshotDigests.has(row.sha256)
    ) {
        return {
            type: "text",
            text: "[Preview screenshot withheld pending confirmation for this asset.]",
        };
    }
    if (row.usageKind === "web_asset") {
        const safeName = sanitizeAssetFilename(row.originalFilename, row.publicId);
        const bytes = await objectStore.get(row.storageKey).catch(() => null);
        if (row.mimeType.startsWith("video/")) {
            if (bytes) {
                webAssetFiles.push({
                    path: `public/media/${safeName}`,
                    content: bytes,
                });
            }
            return {
                type: "text",
                text: `[Approved video asset materialized at public/media/${safeName} (served at /media/${safeName}, ${row.mimeType}). Embed via <video src="/media/${safeName}" autoplay muted loop playsInline preload="metadata">. Do not overwrite this binary file.]`,
            };
        }
        if (bytes) {
            webAssetFiles.push({
                path: `public/assets/${safeName}`,
                content: bytes,
            });
        }
        return {
            type: "text",
            text: `[Publishable web_asset copied to public/assets/${safeName} (${row.mimeType})]`,
        };
    }
    if (options.supportsVision) {
        const bytes = await objectStore.get(row.storageKey).catch(() => null);
        if (!bytes) return null;
        return {
            type: "image",
            imageUrl: `data:${row.mimeType};base64,${bytes.toString("base64")}`,
            mimeType: row.mimeType,
            assetId: row.publicId,
        };
    }
    throw new AppError({
        statusCode: 422,
        code: "MODEL_CAPABILITY_MISSING_VISION",
        message: "The selected model does not support image input.",
    });
}

async function loadMessageAttachments(
    db: AppDatabase,
    objectStore: ObjectStore,
    messageIds: readonly bigint[],
    options: {
        readonly supportsVision: boolean;
        readonly confirmedScreenshotDigests: ReadonlySet<string>;
        readonly recentImageMessages: ReadonlySet<bigint>;
        readonly inputMessageId: bigint;
        readonly projectId: bigint;
        readonly workspaceId?: bigint;
    },
): Promise<{
    partsByMessageId: Map<bigint, UnifiedMessagePart[]>;
    webAssetFiles: SandboxFileEntry[];
}> {
    const partsByMessageId = new Map<bigint, UnifiedMessagePart[]>();
    const webAssetFiles: SandboxFileEntry[] = [];
    if (messageIds.length === 0) return { partsByMessageId, webAssetFiles };

    const rows = await db
        .select({
            messageId: messageAssets.messageId,
            usageKind: messageAssets.usageKind,
            publicId: assets.publicId,
            source: assets.source,
            mimeType: assets.mimeType,
            originalFilename: assets.originalFilename,
            storageKey: assets.storageKey,
            sha256: assets.sha256,
        })
        .from(messageAssets)
        .innerJoin(assets, eq(messageAssets.assetId, assets.id))
        .innerJoin(messages, eq(messages.id, messageAssets.messageId))
        .where(
            and(
                inArray(messageAssets.messageId, [...messageIds]),
                eq(messages.projectId, options.projectId),
                options.workspaceId === undefined
                    ? undefined
                    : eq(assets.workspaceId, options.workspaceId),
                eq(assets.status, "ready"),
            ),
        )
        .orderBy(asc(messageAssets.sortOrder));

    for (const row of rows) {
        const retainOriginal =
            row.usageKind === "web_asset" ||
            row.messageId === options.inputMessageId ||
            (options.supportsVision && options.recentImageMessages.has(row.messageId));
        const part: UnifiedMessagePart | null = retainOriginal
            ? await buildAttachmentPart(row, objectStore, options, webAssetFiles)
            : { type: "text", text: `[Earlier attachment: ${row.usageKind}, ${row.publicId}]` };
        if (!part) continue;
        const list = partsByMessageId.get(row.messageId) ?? [];
        list.push(part);
        partsByMessageId.set(row.messageId, list);
    }
    return { partsByMessageId, webAssetFiles };
}

function formatInteractionHints(
    interactions: ReadonlyArray<{
        readonly kind: string;
        readonly promptPayload: unknown;
        readonly decisionPayload: unknown;
        readonly bindingSnapshot?: unknown;
    }>,
    currentInputRevision?: number,
): string[] {
    const hints: string[] = [];
    for (const item of interactions) {
        const binding = item.bindingSnapshot as { inputRevision?: unknown } | null;
        if (
            item.kind === "plan_approval" &&
            currentInputRevision !== undefined &&
            binding?.inputRevision !== currentInputRevision
        )
            continue;
        const prompt = (item.promptPayload ?? {}) as Record<string, unknown>;
        const decision = (item.decisionPayload ?? {}) as Record<string, unknown>;
        if (item.kind === "clarification") {
            const q = String(prompt.question ?? "");
            const a = String(decision.answer ?? decision.note ?? JSON.stringify(decision));
            hints.push(`[User Clarification Answer] Q: ${q} -> A: ${a}`);
        } else if (item.kind === "plan_approval") {
            const note = decision.note ? ` Note: ${String(decision.note)}` : "";
            hints.push(`[Plan Approved by User]${note}`);
        }
    }
    return hints;
}

function extractVisualEditRef(
    rows: ReadonlyArray<{ readonly metadata: unknown }>,
): VisualEditSourceRef | undefined {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
        const meta = rows[i]?.metadata as Record<string, unknown> | null;
        const ref = meta?.visualEditRef as Record<string, unknown> | undefined;
        if (ref && typeof ref.sourceFile === "string" && typeof ref.line === "number") {
            return {
                sourceFile: ref.sourceFile,
                line: ref.line,
                col: typeof ref.col === "number" ? ref.col : 1,
                elementLabel: typeof ref.elementLabel === "string" ? ref.elementLabel : undefined,
                screenshotAssetId:
                    typeof ref.screenshotAssetId === "string" ? ref.screenshotAssetId : undefined,
            };
        }
    }
    return undefined;
}

async function loadProjectBaselines(
    db: AppDatabase,
    projectId: bigint,
    baseVersionId: bigint | null,
    lineageIds: readonly string[],
    approvedPlanOperationId?: bigint | null,
) {
    const lineage = lineageIds.map(BigInt);
    const requirementOnLineage =
        lineage.length > 0
            ? exists(
                  db
                      .select({ id: projectVersions.id })
                      .from(projectVersions)
                      .where(
                          and(
                              eq(projectVersions.projectId, projectId),
                              eq(
                                  projectVersions.operationId,
                                  projectRequirements.introducedInOperationId,
                              ),
                              inArray(projectVersions.id, lineage),
                          ),
                      ),
              )
            : undefined;
    const reqScopeParts = [
        isNull(projectRequirements.introducedInOperationId),
        ...(requirementOnLineage ? [requirementOnLineage] : []),
        ...(approvedPlanOperationId
            ? [eq(projectRequirements.introducedInOperationId, approvedPlanOperationId)]
            : []),
    ];
    const [memRows, reqRows] = await Promise.all([
        loadLineageEffectiveMemories(db, projectId, baseVersionId, lineage),
        db
            .select()
            .from(projectRequirements)
            .where(and(eq(projectRequirements.projectId, projectId), or(...reqScopeParts))),
    ]);
    const criteriaScope =
        reqRows.length > 0
            ? or(
                  isNull(acceptanceCriteria.requirementId),
                  inArray(
                      acceptanceCriteria.requirementId,
                      reqRows.map((row) => row.id),
                  ),
              )
            : isNull(acceptanceCriteria.requirementId);
    const critRows = await db
        .select()
        .from(acceptanceCriteria)
        .where(
            and(
                eq(acceptanceCriteria.projectId, projectId),
                eq(acceptanceCriteria.status, "active"),
                criteriaScope,
            ),
        );
    return { memRows, reqRows, critRows };
}

async function loadRecentVisibleMessages(
    db: AppDatabase,
    ctx: ContextAssemblyOpInput,
    lineageIds: readonly string[],
    coveredThroughSequence: bigint | undefined,
) {
    const lineage = lineageIds.map(BigInt);
    const deliveredInLineage =
        lineage.length > 0
            ? exists(
                  db
                      .select({ id: projectVersions.id })
                      .from(projectVersions)
                      .where(
                          and(
                              eq(projectVersions.projectId, ctx.project.id),
                              eq(projectVersions.operationId, messages.operationId),
                              inArray(projectVersions.id, lineage),
                          ),
                      ),
              )
            : undefined;
    const basedOnLineage =
        lineage.length > 0
            ? or(
                  isNull(projectOperations.baseVersionId),
                  inArray(projectOperations.baseVersionId, lineage),
              )
            : isNull(projectOperations.baseVersionId);
    return db
        .select({
            id: messages.id,
            role: messages.role,
            content: messages.content,
            metadata: messages.metadata,
        })
        .from(messages)
        .leftJoin(projectOperations, eq(projectOperations.id, messages.operationId))
        .where(
            and(
                eq(messages.conversationId, ctx.conversation.id),
                eq(messages.projectId, ctx.project.id),
                isEffectiveMessage(),
                gt(messages.sequence, coveredThroughSequence ?? 0n),
                or(
                    eq(messages.role, "user"),
                    eq(messages.operationId, ctx.operation.id),
                    and(eq(projectOperations.kind, "plan"), basedOnLineage),
                    and(eq(messages.type, "design_card"), basedOnLineage),
                    deliveredInLineage,
                ),
            ),
        )
        .orderBy(desc(messages.sequence))
        .limit(10);
}

async function loadInitialDbRecords(
    db: AppDatabase,
    ctx: ContextAssemblyOpInput,
    lineageIds: readonly string[],
) {
    const approvedPlanId = ctx.run.approvedPlanArtifactId;
    const approvedDesignId = ctx.run.approvedDesignArtifactId;
    const [approvedPlans, approvedDesigns, summaryRows, answeredInteractions] = await Promise.all([
        approvedPlanId
            ? db
                  .select()
                  .from(artifacts)
                  .where(
                      and(
                          eq(artifacts.id, approvedPlanId),
                          eq(artifacts.projectId, ctx.project.id),
                          eq(artifacts.kind, "plan"),
                          ctx.operation.baseVersionId === null
                              ? isNull(artifacts.baseVersionId)
                              : eq(artifacts.baseVersionId, ctx.operation.baseVersionId),
                      ),
                  )
                  .limit(1)
            : [],
        approvedDesignId
            ? db
                  .select()
                  .from(artifacts)
                  .where(
                      and(
                          eq(artifacts.id, approvedDesignId),
                          eq(artifacts.projectId, ctx.project.id),
                          eq(artifacts.kind, "design"),
                          ctx.operation.baseVersionId === null
                              ? isNull(artifacts.baseVersionId)
                              : eq(artifacts.baseVersionId, ctx.operation.baseVersionId),
                      ),
                  )
                  .limit(1)
            : [],
        db
            .select()
            .from(conversationSummaries)
            .where(
                and(
                    eq(conversationSummaries.conversationId, ctx.conversation.id),
                    isEffectiveSummary(),
                    lineageIds.length > 0
                        ? or(
                              isNull(conversationSummaries.boundVersionId),
                              inArray(conversationSummaries.boundVersionId, lineageIds.map(BigInt)),
                          )
                        : isNull(conversationSummaries.boundVersionId),
                ),
            )
            .orderBy(
                desc(conversationSummaries.coveredThroughMessageSeq),
                desc(conversationSummaries.id),
            )
            .limit(1),
        db
            .select()
            .from(operationInteractions)
            .where(
                and(
                    eq(operationInteractions.operationId, ctx.operation.id),
                    eq(operationInteractions.status, "answered"),
                ),
            )
            .orderBy(asc(operationInteractions.createdAt)),
    ]);
    const baselines = await loadProjectBaselines(
        db,
        ctx.project.id,
        ctx.operation.baseVersionId,
        lineageIds,
        approvedPlans[0]?.sourceOperationId ?? null,
    );
    if (approvedPlanId && !approvedPlans[0]) {
        throw new AppError({
            statusCode: 409,
            code: "BASE_VERSION_STALE",
            message: "The approved plan does not apply to the operation base version.",
        });
    }
    if (approvedDesignId && !approvedDesigns[0]) {
        throw new AppError({
            statusCode: 409,
            code: "BASE_VERSION_STALE",
            message: "The approved design does not apply to the operation base version.",
        });
    }
    const recentRows = await loadRecentVisibleMessages(
        db,
        ctx,
        lineageIds,
        summaryRows[0]?.coveredThroughMessageSeq,
    );
    return {
        ...baselines,
        summaryRows,
        answeredInteractions,
        approvedPlan:
            ctx.operation.inputRevision !== undefined &&
            approvedPlans[0]?.inputRevision !== ctx.operation.inputRevision
                ? undefined
                : approvedPlans[0],
        approvedDesign: approvedDesigns[0],
        recentMessages: recentRows.reverse(),
    };
}

export async function loadIntentContext(db: AppDatabase, ctx: ContextAssemblyOpInput) {
    const lineageIds = await collectVersionLineageIds(
        db,
        ctx.project.id,
        ctx.operation.baseVersionId,
    );
    const [loaded, inputMessage, references, appliedInstructions, rejectedScopeRows] =
        await Promise.all([
            loadInitialDbRecords(db, ctx, lineageIds),
            db
                .select({ metadata: messages.metadata })
                .from(messages)
                .where(
                    and(
                        eq(messages.id, ctx.run.inputMessageId),
                        eq(messages.projectId, ctx.project.id),
                        eq(messages.conversationId, ctx.conversation.id),
                    ),
                )
                .then((rows) => rows[0]),
            loadIntentAttachmentRefs(db, ctx),
            loadAppliedSteerRows(db, ctx),
            db
                .select()
                .from(operationInteractions)
                .where(
                    and(
                        eq(operationInteractions.operationId, ctx.operation.id),
                        eq(operationInteractions.kind, "scope_change_confirmation"),
                        eq(operationInteractions.status, "rejected"),
                    ),
                )
                .orderBy(asc(operationInteractions.createdAt))
                .limit(20),
        ]);
    const visualEdit = (inputMessage?.metadata as { visualEditRef?: unknown } | null)
        ?.visualEditRef;
    const mergedSteerTexts = appliedInstructions.map((row) => row.content);
    const effectiveMessage = buildEffectiveMessage(ctx.userPrompt, mergedSteerTexts);
    const evidence = buildIntentEvidence(loaded, appliedInstructions, ctx.run.inputMessageId);
    return {
        evidence,
        effectiveMessage,
        mergedSteerTexts,
        mergedSteerRows: appliedInstructions.map((row) => ({
            updatedAt: row.updatedAt,
            content: row.content,
        })),
        references,
        answeredInteractions: loaded.answeredInteractions,
        scopeDecisionRows: [...loaded.answeredInteractions, ...rejectedScopeRows],
        visualEdit:
            visualEdit === undefined ? undefined : visualEditRefSchema.safeParse(visualEdit),
    };
}

async function loadIntentAttachmentRefs(db: AppDatabase, ctx: ContextAssemblyOpInput) {
    const rows = await db
        .select({
            id: assets.publicId,
            name: assets.originalFilename,
        })
        .from(messageAssets)
        .innerJoin(assets, eq(assets.id, messageAssets.assetId))
        .innerJoin(messages, eq(messages.id, messageAssets.messageId))
        .where(
            and(
                eq(messageAssets.messageId, ctx.run.inputMessageId),
                eq(messages.projectId, ctx.project.id),
                ctx.project.workspaceId === undefined
                    ? undefined
                    : eq(assets.workspaceId, ctx.project.workspaceId),
                eq(assets.status, "ready"),
                inArray(messageAssets.usageKind, [
                    "issue_screenshot",
                    "style_reference",
                    "web_asset",
                ]),
            ),
        );
    return rows.map((row): IntentReference => ({
        id: row.id,
        kind: "resource",
        mention: row.name.slice(0, 240),
    }));
}

async function loadAppliedSteerRows(db: AppDatabase, ctx: ContextAssemblyOpInput) {
    return db
        .select({
            id: messages.id,
            content: messages.content,
            updatedAt: operationInstructions.updatedAt,
        })
        .from(operationInstructions)
        .innerJoin(messages, eq(messages.id, operationInstructions.messageId))
        .where(
            and(
                eq(operationInstructions.operationId, ctx.operation.id),
                eq(operationInstructions.status, "merged"),
                eq(messages.projectId, ctx.project.id),
                eq(messages.conversationId, ctx.conversation.id),
            ),
        )
        .orderBy(asc(operationInstructions.appliedInputRevision), asc(messages.sequence))
        .limit(200);
}

function buildIntentEvidence(
    loaded: Awaited<ReturnType<typeof loadInitialDbRecords>>,
    applied: readonly { id: bigint; content: string }[],
    inputMessageId: bigint,
): IntentEvidence[] {
    const evidence: IntentEvidence[] = [];
    const add = (kind: IntentEvidence["kind"], text: string) => {
        if (text.trim()) evidence.push({ kind, text: text.slice(0, 1800) });
    };
    if (loaded.approvedPlan) add("plan", JSON.stringify(loaded.approvedPlan.contentJson));
    for (const row of loaded.reqRows.filter((row) => row.status === "active").slice(0, 4)) {
        add("requirement", `${row.title}: ${row.description}`);
    }
    for (const row of loaded.critRows.slice(0, 4)) add("acceptance", row.description);
    for (const mem of selectMemoriesForIntent(loaded.memRows, 4)) {
        const memKind = mem.sourceType === "user_explicit" ? "memory_explicit" : "memory_inferred";
        add(memKind, `[${mem.category}] ${mem.content}`);
    }
    const latestSummary = loaded.summaryRows[0];
    if (latestSummary) add("summary", latestSummary.summaryText);
    for (const row of loaded.answeredInteractions
        .filter((item) => item.kind === "clarification")
        .slice(-4)) {
        const prompt = (row.promptPayload ?? {}) as { question?: unknown };
        const decision = (row.decisionPayload ?? {}) as { answer?: unknown; note?: unknown };
        const question = String(prompt.question ?? "").trim();
        const answer = String(decision.answer ?? decision.note ?? "").trim();
        if (answer) {
            evidence.push({
                kind: "clarification",
                text: answer.slice(0, 1800),
                ...(question ? { question: question.slice(0, 600) } : {}),
                answer: answer.slice(0, 1800),
            });
        }
    }
    const appliedIds = new Set(applied.map((row) => row.id));
    for (const row of loaded.recentMessages.slice(-6)) {
        if (row.id !== inputMessageId && !appliedIds.has(row.id)) {
            add("history", `${row.role}: ${row.content}`);
        }
    }
    return evidence.slice(0, 24);
}

function buildColdResumeFromLoaded(
    ctx: ContextAssemblyOpInput,
    lineageIds: readonly string[],
    loaded: Awaited<ReturnType<typeof loadInitialDbRecords>>,
    memoryTokenBudget: number,
) {
    const projected = projectMemoriesForContext(loaded.memRows, { maxTokens: memoryTokenBudget });
    const cold = reconstructColdResumeContext({
        projectId: ctx.project.publicId,
        baseVersionId: ctx.operation.baseVersionId?.toString() ?? "none",
        baseVersionLineageIds: lineageIds,
        requirements: loaded.reqRows.map((r) => ({
            id: r.publicId,
            title: `${r.title}: ${r.description}`,
            status: r.status === "active" ? "active" : "superseded",
        })),
        acceptanceCriteria: loaded.critRows.map((c) => ({
            id: c.publicId,
            description: c.description,
            blocking: c.severity === "blocking",
        })),
        projectMemories: projected.selected.map((m) => ({
            id: m.publicId,
            versionId: m.versionId?.toString() ?? null,
            category: m.category,
            summary: m.content,
        })),
        conversationSummaries: loaded.summaryRows.map((s) => ({
            id: s.id.toString(),
            summary: s.summaryText,
            coveredUntilSequence: Number(s.coveredThroughMessageSeq),
        })),
        recentVisibleMessages: loaded.recentMessages
            .filter((m) => m.role === "user" || m.role === "assistant")
            .map((m) => ({ role: m.role as "user" | "assistant", content: m.content })),
    });
    return { cold, overflowCount: projected.overflowCount };
}

function buildConversationMessages(
    systemPrompt: string,
    recentMessages: ReadonlyArray<{
        readonly id: bigint;
        readonly role: string;
        readonly content: string;
    }>,
    partsByMessageId: ReadonlyMap<bigint, UnifiedMessagePart[]>,
    ctx: ContextAssemblyOpInput,
): UnifiedMessage[] {
    const messagesList: UnifiedMessage[] = [
        { role: "system", content: [{ type: "text", text: systemPrompt }] },
    ];
    if (!recentMessages.some((m) => m.id === ctx.run.inputMessageId) && ctx.userPrompt) {
        messagesList.push({
            role: "user",
            preserveInContext: true,
            content: [
                { type: "text", text: ctx.userPrompt },
                ...(partsByMessageId.get(ctx.run.inputMessageId) ?? []),
            ],
        });
    }
    for (const m of recentMessages) {
        if (m.role !== "user" && m.role !== "assistant") continue;
        const extraParts = partsByMessageId.get(m.id) ?? [];
        messagesList.push({
            role: m.role,
            preserveInContext: m.id === ctx.run.inputMessageId,
            content: [{ type: "text", text: m.content }, ...extraParts],
        });
    }
    return messagesList;
}

function resolveEndpointCapabilities(env: BackendEnv, mode: SubmitMode) {
    const profile = buildDefaultModelProfile(env);
    const endpoint = profile.endpoints[profile.routing[mode === "plan" ? "planning" : "coding"]];
    if (!endpoint) throw new Error("The operation model route is not configured.");
    return endpoint;
}

function boundRecentConversation(
    messagesList: UnifiedMessage[],
    endpoint: ModelEndpointConfig,
    purpose: "planning" | "coding",
): UnifiedMessage[] {
    const turns = messagesList.flatMap((message, index) =>
        message.role === "user" ? [index] : [],
    );
    const protectedTail = turns.at(-2) ?? turns.at(-1) ?? messagesList.length;
    const budget = Math.floor(
        (endpoint.contextWindowTokens -
            endpoint.maxOutputTokens -
            Math.floor(endpoint.contextWindowTokens * 0.1) -
            2048) *
            0.2,
    );
    let used = 0;
    const kept: UnifiedMessage[] = [];
    for (let index = messagesList.length - 1; index >= 0; index -= 1) {
        const message = messagesList[index]!;
        if (message.role === "system" || message.preserveInContext) {
            kept.push(message);
            continue;
        }
        const estimated = estimateOpenAiInputTokens(endpoint, { messages: [message], purpose });
        if (used + estimated <= budget || index >= protectedTail) {
            kept.push(index >= protectedTail ? { ...message, preserveInContext: true } : message);
            used += estimated;
        }
    }
    return kept.reverse();
}

export interface AssembleInitialContextDeps {
    readonly db: AppDatabase;
    readonly env: BackendEnv;
    readonly objectStore?: ObjectStore;
}

function buildPromptForLoadedContext(
    ctx: ContextAssemblyOpInput,
    cold: ReturnType<typeof buildColdResumeFromLoaded>["cold"],
    overflowCount: number,
    loaded: Awaited<ReturnType<typeof loadInitialDbRecords>>,
    mode: SubmitMode,
    role: AgentRole,
    intent?: IntentIR,
    verifiedVisualRef?: VisualEditSourceRef | null,
) {
    const visualEditRef =
        verifiedVisualRef === null
            ? undefined
            : (verifiedVisualRef ??
              extractVisualEditRef(
                  loaded.recentMessages.filter((message) => message.id === ctx.run.inputMessageId),
              ));
    return assembleAgentPrompt({
        role,
        mode,
        userLocale: "zh-CN",
        skills: detectNeededSkills(ctx.userPrompt, visualEditRef !== undefined, intent),
        tools: buildToolSchemas(mode, role, { includeMemoryQuery: overflowCount > 0 }),
        baseVersionId: cold.baseVersionId,
        activeRequirements: cold.activeRequirements.map((r) => r.title),
        acceptanceCriteria: cold.acceptanceCriteria.map((c) => c.description),
        upstreamSummaries: [
            ...(loaded.approvedDesign
                ? [
                      `[Approved Design Contract ${loaded.approvedDesign.publicId} (rev ${loaded.approvedDesign.revision}) — follow this approved layout, color palette, typography, and component hierarchy faithfully] ${JSON.stringify(loaded.approvedDesign.contentJson)}`,
                  ]
                : []),
            ...(loaded.approvedPlan
                ? [
                      `[Approved Plan ${loaded.approvedPlan.publicId}] ${JSON.stringify(loaded.approvedPlan.contentJson)}`,
                  ]
                : []),
            ...cold.lineageMemories.map((m) => `[${m.category}] ${m.summary}`),
            ...(overflowCount > 0
                ? [
                      `[Project Memory Notice] ${overflowCount} additional lineage memories were omitted for budget; call memory_query when you need earlier decisions or constraints.`,
                  ]
                : []),
            ...cold.verifiedSummaries.map((s) => `[Conversation Summary] ${s.summary}`),
        ],
        visualEditRef,
    });
}

export async function assembleInitialContext(
    deps: AssembleInitialContextDeps,
    ctx: ContextAssemblyOpInput,
    mode: SubmitMode,
    role: AgentRole,
    intent?: IntentIR,
    verifiedVisualRef?: VisualEditSourceRef | null,
): Promise<AssembledInitialContext> {
    const lineageIds = await collectVersionLineageIds(
        deps.db,
        ctx.project.id,
        ctx.operation.baseVersionId,
    );
    const loaded = await loadInitialDbRecords(deps.db, ctx, lineageIds);
    const endpoint = resolveEndpointCapabilities(deps.env, mode);
    const { supportsVision, contextWindowTokens } = endpoint;
    const effectiveBudget = computeEffectiveBudget(
        contextWindowTokens,
        endpoint.maxOutputTokens,
        2048,
    );
    const { cold, overflowCount } = buildColdResumeFromLoaded(
        ctx,
        lineageIds,
        loaded,
        computeMemoryTokenBudget(effectiveBudget),
    );
    const confirmedScreenshotDigests = new Set<string>();
    for (const interaction of loaded.answeredInteractions) {
        const binding = interaction.bindingSnapshot as { screenshot_digest?: unknown } | null;
        if (
            interaction.kind === "screenshot_confirmation" &&
            typeof binding?.screenshot_digest === "string"
        ) {
            confirmedScreenshotDigests.add(binding.screenshot_digest);
        }
    }
    const msgIds = [
        ...new Set([...loaded.recentMessages.map((m) => m.id), ctx.run.inputMessageId]),
    ];
    const objectStore = deps.objectStore ?? createLocalObjectStore(deps.env.AB_DATA_ROOT);
    const { partsByMessageId, webAssetFiles } = await loadMessageAttachments(
        deps.db,
        objectStore,
        msgIds,
        {
            supportsVision,
            projectId: ctx.project.id,
            workspaceId: ctx.project.workspaceId,
            confirmedScreenshotDigests,
            inputMessageId: ctx.run.inputMessageId,
            recentImageMessages: new Set([
                ctx.run.inputMessageId,
                ...loaded.recentMessages
                    .filter((message) => message.role === "user")
                    .slice(-3)
                    .map((message) => message.id),
            ]),
        },
    );
    if (supportsVision && loaded.approvedDesign) {
        const assetPubId = (loaded.approvedDesign.contentJson as { assetPublicId?: unknown } | null)
            ?.assetPublicId;
        if (typeof assetPubId === "string" && assetPubId.length > 0) {
            const [assetRow] = await deps.db
                .select({
                    publicId: assets.publicId,
                    mimeType: assets.mimeType,
                    storageKey: assets.storageKey,
                })
                .from(assets)
                .where(
                    and(
                        eq(assets.publicId, assetPubId),
                        eq(assets.projectId, ctx.project.id),
                        ctx.project.workspaceId === undefined
                            ? undefined
                            : eq(assets.workspaceId, ctx.project.workspaceId),
                        eq(assets.source, "generated_asset"),
                        eq(assets.status, "ready"),
                    ),
                )
                .limit(1);
            if (assetRow) {
                const bytes = await objectStore.get(assetRow.storageKey).catch(() => null);
                if (bytes) {
                    const existing = partsByMessageId.get(ctx.run.inputMessageId) ?? [];
                    existing.push({
                        type: "image",
                        imageUrl: `data:${assetRow.mimeType};base64,${bytes.toString("base64")}`,
                        mimeType: assetRow.mimeType,
                        assetId: assetRow.publicId,
                    });
                    partsByMessageId.set(ctx.run.inputMessageId, existing);
                }
            }
        }
    }
    const assembled = buildPromptForLoadedContext(
        ctx,
        cold,
        overflowCount,
        loaded,
        mode,
        role,
        intent,
        verifiedVisualRef,
    );
    const baseMessages = boundRecentConversation(
        buildConversationMessages(
            assembled.systemPrompt,
            loaded.recentMessages,
            partsByMessageId,
            ctx,
        ),
        endpoint,
        mode === "plan" ? "planning" : "coding",
    );
    const dynamicTailHints = formatInteractionHints(
        loaded.answeredInteractions,
        ctx.operation.inputRevision,
    );
    return {
        messagesList: appendDynamicTailHints(baseMessages, dynamicTailHints),
        baseMessages,
        dynamicTailHints,
        webAssetFiles,
        activeSkills: assembled.activeSkills,
        contextWindowTokens,
        prefixDigest: assembled.prefixDigest,
        hasAnsweredClarification: loaded.answeredInteractions.some(
            (i) => i.kind === "clarification",
        ),
        enableMemoryQuery: overflowCount > 0,
        memoryOverflowCount: overflowCount,
    };
}
