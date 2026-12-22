import { and, asc, desc, eq, gt, inArray } from "drizzle-orm";
import type { AgentRole, SubmitMode } from "@app-builder/contracts";
import { reconstructColdResumeContext } from "../agents/context-compactor.js";
import type { UnifiedMessage, UnifiedMessagePart } from "../agents/model-gateway.js";
import {
    assembleAgentPrompt,
    type SkillId,
    type VisualEditSourceRef,
} from "../agents/prompt-assembler.js";
import type { BackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    acceptanceCriteria,
    assets,
    conversationSummaries,
    messageAssets,
    messages,
    operationInteractions,
    projectMemories,
    projectRequirements,
    projectVersions,
} from "../infrastructure/db/schema/index.js";
import type { SandboxFileEntry } from "../infrastructure/sandbox/sandbox-provider.js";
import {
    createLocalObjectStore,
    type ObjectStore,
} from "../infrastructure/storage/local-object-store.js";
import { detectNeededSkills } from "./context-compaction-helper.js";
import { buildDefaultModelProfile } from "./orchestration-helpers.js";
import { buildToolSchemas } from "./tool-executor.js";

export {
    detectNeededSkills,
    estimateMessagesTokens,
    maybeCompactLoopMessages,
    type LoopCompactionState,
} from "./context-compaction-helper.js";

export interface ContextAssemblyOpInput {
    readonly project: { readonly id: bigint; readonly publicId: string };
    readonly operation: { readonly id: bigint; readonly baseVersionId: bigint | null };
    readonly run: { readonly inputMessageId: bigint };
    readonly conversation: { readonly id: bigint };
    readonly userPrompt: string;
}

export interface AssembledInitialContext {
    readonly messagesList: UnifiedMessage[];
    readonly webAssetFiles: SandboxFileEntry[];
    readonly activeSkills: readonly SkillId[];
    readonly contextWindowTokens: number;
    readonly hasAnsweredClarification: boolean;
}

async function collectVersionLineageIds(
    db: AppDatabase,
    baseVersionId: bigint | null,
): Promise<string[]> {
    if (!baseVersionId) return [];
    const lineage: string[] = [];
    const visited = new Set<string>();
    let current: bigint | null = baseVersionId;
    while (current && lineage.length < 50) {
        const key = current.toString();
        if (visited.has(key)) break;
        visited.add(key);
        lineage.push(key);
        const [row] = await db
            .select({
                baseVersionId: projectVersions.baseVersionId,
                previousVersionId: projectVersions.previousVersionId,
            })
            .from(projectVersions)
            .where(eq(projectVersions.id, current))
            .limit(1);
        current = row?.baseVersionId ?? row?.previousVersionId ?? null;
    }
    return lineage;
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
    },
    objectStore: ObjectStore,
    options: { readonly supportsVision: boolean; readonly hasScreenshotConfirmation: boolean },
    webAssetFiles: SandboxFileEntry[],
): Promise<UnifiedMessagePart | null> {
    if (row.usageKind === "web_asset") {
        const safeName = sanitizeAssetFilename(row.originalFilename, row.publicId);
        const bytes = await objectStore.get(row.storageKey).catch(() => null);
        if (bytes) {
            webAssetFiles.push({
                path: `public/assets/${safeName}`,
                content: bytes.toString("utf8"),
            });
        }
        return {
            type: "text",
            text: `[Publishable web_asset copied to public/assets/${safeName} (${row.mimeType})]`,
        };
    }
    if (row.source === "preview_screenshot" && !options.hasScreenshotConfirmation) {
        return {
            type: "text",
            text: `[Preview screenshot '${row.originalFilename}' withheld pending screenshot_confirmation]`,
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
    return {
        type: "text",
        text: `[Attached ${row.usageKind}: ${row.originalFilename} (${row.mimeType}); vision unavailable on current endpoint]`,
    };
}

async function loadMessageAttachments(
    db: AppDatabase,
    objectStore: ObjectStore,
    messageIds: readonly bigint[],
    options: { readonly supportsVision: boolean; readonly hasScreenshotConfirmation: boolean },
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
        })
        .from(messageAssets)
        .innerJoin(assets, eq(messageAssets.assetId, assets.id))
        .where(inArray(messageAssets.messageId, [...messageIds]))
        .orderBy(asc(messageAssets.sortOrder));

    for (const row of rows) {
        const part = await buildAttachmentPart(row, objectStore, options, webAssetFiles);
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
    }>,
): string[] {
    const hints: string[] = [];
    for (const item of interactions) {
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

async function loadProjectBaselines(db: AppDatabase, projectId: bigint) {
    const [memRows, reqRows, critRows] = await Promise.all([
        db
            .select()
            .from(projectMemories)
            .where(
                and(eq(projectMemories.projectId, projectId), eq(projectMemories.status, "active")),
            ),
        db.select().from(projectRequirements).where(eq(projectRequirements.projectId, projectId)),
        db
            .select()
            .from(acceptanceCriteria)
            .where(
                and(
                    eq(acceptanceCriteria.projectId, projectId),
                    eq(acceptanceCriteria.status, "active"),
                ),
            ),
    ]);
    return { memRows, reqRows, critRows };
}

async function loadInitialDbRecords(db: AppDatabase, ctx: ContextAssemblyOpInput) {
    const [baselines, summaryRows, answeredInteractions] = await Promise.all([
        loadProjectBaselines(db, ctx.project.id),
        db
            .select()
            .from(conversationSummaries)
            .where(eq(conversationSummaries.conversationId, ctx.conversation.id))
            .orderBy(desc(conversationSummaries.coveredThroughMessageSeq))
            .limit(3),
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
    const latestSeq = summaryRows[0]?.coveredThroughMessageSeq ?? 0n;
    const recentRows = await db
        .select()
        .from(messages)
        .where(
            and(eq(messages.conversationId, ctx.conversation.id), gt(messages.sequence, latestSeq)),
        )
        .orderBy(desc(messages.sequence))
        .limit(10);
    return {
        ...baselines,
        summaryRows,
        answeredInteractions,
        recentMessages: recentRows.reverse(),
    };
}

function buildColdResumeFromLoaded(
    ctx: ContextAssemblyOpInput,
    lineageIds: readonly string[],
    loaded: Awaited<ReturnType<typeof loadInitialDbRecords>>,
) {
    return reconstructColdResumeContext({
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
        projectMemories: loaded.memRows
            .filter((m) => m.versionId !== null)
            .map((m) => ({
                id: m.publicId,
                versionId: m.versionId!.toString(),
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
    for (const m of recentMessages) {
        if (m.role !== "user" && m.role !== "assistant") continue;
        const extraParts = partsByMessageId.get(m.id) ?? [];
        messagesList.push({
            role: m.role,
            content: [{ type: "text", text: m.content }, ...extraParts],
        });
    }
    if (recentMessages.length === 0 && ctx.userPrompt) {
        const extraParts = partsByMessageId.get(ctx.run.inputMessageId) ?? [];
        messagesList.push({
            role: "user",
            content: [{ type: "text", text: ctx.userPrompt }, ...extraParts],
        });
    }
    return messagesList;
}

function resolveEndpointCapabilities(env: BackendEnv, mode: SubmitMode) {
    const profile = buildDefaultModelProfile(env);
    const endpoint = profile.endpoints[profile.routing[mode === "plan" ? "planning" : "coding"]];
    return {
        supportsVision: endpoint?.supportsVision === true,
        contextWindowTokens: endpoint?.contextWindowTokens ?? 64_000,
    };
}

export interface AssembleInitialContextDeps {
    readonly db: AppDatabase;
    readonly env: BackendEnv;
    readonly objectStore?: ObjectStore;
}

function buildPromptForLoadedContext(
    ctx: ContextAssemblyOpInput,
    cold: ReturnType<typeof buildColdResumeFromLoaded>,
    loaded: Awaited<ReturnType<typeof loadInitialDbRecords>>,
    mode: SubmitMode,
    role: AgentRole,
) {
    const visualEditRef = extractVisualEditRef(loaded.recentMessages);
    return assembleAgentPrompt({
        role,
        mode,
        userLocale: "zh-CN",
        skills: detectNeededSkills(ctx.userPrompt, visualEditRef !== undefined),
        tools: buildToolSchemas(mode, role),
        baseVersionId: cold.baseVersionId,
        activeRequirements: cold.activeRequirements.map((r) => r.title),
        acceptanceCriteria: cold.acceptanceCriteria.map((c) => c.description),
        upstreamSummaries: [
            ...cold.lineageMemories.map((m) => `[${m.category}] ${m.summary}`),
            ...cold.verifiedSummaries.map((s) => `[Conversation Summary] ${s.summary}`),
        ],
        visualEditRef,
        dynamicTailHints: formatInteractionHints(loaded.answeredInteractions),
    });
}

export async function assembleInitialContext(
    deps: AssembleInitialContextDeps,
    ctx: ContextAssemblyOpInput,
    mode: SubmitMode,
    role: AgentRole,
): Promise<AssembledInitialContext> {
    const lineageIds = await collectVersionLineageIds(deps.db, ctx.operation.baseVersionId);
    const loaded = await loadInitialDbRecords(deps.db, ctx);
    const cold = buildColdResumeFromLoaded(ctx, lineageIds, loaded);
    const { supportsVision, contextWindowTokens } = resolveEndpointCapabilities(deps.env, mode);
    const hasScreenshotConfirmation = loaded.answeredInteractions.some(
        (i) => i.kind === "screenshot_confirmation",
    );
    const msgIds = [
        ...new Set([...loaded.recentMessages.map((m) => m.id), ctx.run.inputMessageId]),
    ];
    const objectStore = deps.objectStore ?? createLocalObjectStore(deps.env.AB_DATA_ROOT);
    const { partsByMessageId, webAssetFiles } = await loadMessageAttachments(
        deps.db,
        objectStore,
        msgIds,
        { supportsVision, hasScreenshotConfirmation },
    );
    const assembled = buildPromptForLoadedContext(ctx, cold, loaded, mode, role);
    return {
        messagesList: buildConversationMessages(
            assembled.systemPrompt,
            loaded.recentMessages,
            partsByMessageId,
            ctx,
        ),
        webAssetFiles,
        activeSkills: assembled.activeSkills,
        contextWindowTokens,
        hasAnsweredClarification: loaded.answeredInteractions.some(
            (i) => i.kind === "clarification",
        ),
    };
}
