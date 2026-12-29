import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, isNull, or } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Logger } from "pino";
import type { ModelGateway } from "../agents/model-gateway.js";
import type { BackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import type { DatabaseExecutor } from "../infrastructure/db/tx.js";
import {
    assets,
    conversationSummaries,
    conversations,
    messages,
    projectOperations,
    projectVersions,
    projects,
} from "../infrastructure/db/schema/index.js";
import type { ObjectStore } from "../infrastructure/storage/local-object-store.js";
import {
    beforeUnresolvedInput,
    isEffectiveMessage,
    isEffectiveSummary,
} from "./effective-input.js";
import { hasSummaryModelConfigured, tryBuildSemanticSummary } from "./semantic-summary-helper.js";
import { redactSensitiveToolText } from "./tool-persistence.js";

export interface ConversationSummaryJobPayload {
    readonly projectPublicId: string;
    readonly conversationPublicId: string;
    readonly versionId?: string;
}

export interface ThumbnailCaptureJobPayload {
    readonly projectPublicId: string;
    readonly versionPublicId: string;
}

interface SummaryMessageRow {
    readonly sequence: bigint;
    readonly role: string;
    readonly status: string;
    readonly content: string;
}

function truncateSnippet(text: string, maxLen = 140): string {
    const collapsed = text.replace(/\s+/g, " ").trim();
    return collapsed.length <= maxLen ? collapsed : `${collapsed.slice(0, maxLen - 1)}…`;
}

function escapeXml(value: string): string {
    return value
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&apos;");
}

function mergeSnippets(
    previous: unknown,
    rows: readonly SummaryMessageRow[],
    role: string,
    limit: number,
): string[] {
    const prior = Array.isArray(previous)
        ? previous.filter((item): item is string => typeof item === "string")
        : [];
    const next = rows
        .filter((row) => row.role === role)
        .map((row) => truncateSnippet(redactSensitiveToolText(row.content)));
    return [...new Set([...prior, ...next])].slice(-limit);
}

function readStringList(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : [];
}

function buildDeterministicSummary(
    rows: readonly SummaryMessageRow[],
    previous: unknown,
    versionId?: string,
): { summaryText: string; structuredFacts: Record<string, unknown> } {
    const prior = previous as {
        userGoals?: unknown;
        assistantUpdates?: unknown;
        confirmedDecisions?: unknown;
        rejectedDirections?: unknown;
        openQuestions?: unknown;
    } | null;
    const userGoals = mergeSnippets(prior?.userGoals, rows, "user", 18);
    const assistantUpdates = mergeSnippets(prior?.assistantUpdates, rows, "assistant", 8);
    const latestAssistant = [...rows].reverse().find((row) => row.role === "assistant");
    const latestDeliveryStatus = latestAssistant
        ? `${latestAssistant.status}: ${truncateSnippet(redactSensitiveToolText(latestAssistant.content), 100)}`
        : "in_progress";
    const parts: string[] = [];
    if (userGoals.length > 0) parts.push(`User goals: ${userGoals.join(" | ")}`);
    if (assistantUpdates.length > 0)
        parts.push(`Assistant updates: ${assistantUpdates.join(" | ")}`);
    parts.push(`Latest status: ${latestDeliveryStatus}`);
    if (versionId) parts.push(`Bound version: ${versionId}`);
    return {
        summaryText: parts.join("\n"),
        structuredFacts: {
            userGoals,
            assistantUpdates,
            confirmedDecisions: readStringList(prior?.confirmedDecisions),
            rejectedDirections: readStringList(prior?.rejectedDirections),
            openQuestions: readStringList(prior?.openQuestions),
            latestDeliveryStatus,
            messageCount: rows.length,
            versionPublicId: versionId ?? null,
            summarySource: "deterministic_fallback",
        },
    };
}

async function resolveBoundVersionId(
    db: DatabaseExecutor,
    projectId: bigint,
    versionPublicId?: string,
): Promise<bigint | null> {
    if (!versionPublicId) return null;
    const [row] = await db
        .select({ id: projectVersions.id })
        .from(projectVersions)
        .where(
            and(
                eq(projectVersions.projectId, projectId),
                eq(projectVersions.publicId, versionPublicId),
            ),
        )
        .limit(1);
    return row?.id ?? null;
}

async function loadLatestSummaryCursor(
    db: DatabaseExecutor,
    conversationId: bigint,
    versionId: bigint | null,
) {
    const [prior] = await db
        .select({
            sequence: conversationSummaries.coveredThroughMessageSeq,
            structuredFacts: conversationSummaries.structuredFacts,
        })
        .from(conversationSummaries)
        .where(
            and(
                eq(conversationSummaries.conversationId, conversationId),
                isEffectiveSummary(),
                versionId === null
                    ? isNull(conversationSummaries.boundVersionId)
                    : eq(conversationSummaries.boundVersionId, versionId),
            ),
        )
        .orderBy(
            desc(conversationSummaries.coveredThroughMessageSeq),
            desc(conversationSummaries.id),
        )
        .limit(1);
    return prior;
}

async function loadLatestSummaryAnchorId(
    db: DatabaseExecutor,
    conversationId: bigint,
    versionId: bigint | null,
): Promise<bigint> {
    const [latestRow] = await db
        .select({ id: conversationSummaries.id })
        .from(conversationSummaries)
        .where(
            and(
                eq(conversationSummaries.conversationId, conversationId),
                versionId === null
                    ? isNull(conversationSummaries.boundVersionId)
                    : eq(conversationSummaries.boundVersionId, versionId),
            ),
        )
        .orderBy(desc(conversationSummaries.id))
        .limit(1);
    return latestRow?.id ?? 0n;
}

async function loadSummaryDelta(
    db: DatabaseExecutor,
    conversationId: bigint,
    versionId: bigint | null,
) {
    const prior = await loadLatestSummaryCursor(db, conversationId, versionId);
    const onVersion =
        versionId === null
            ? isNull(projectOperations.baseVersionId)
            : eq(projectOperations.baseVersionId, versionId);
    const newMessages = await db
        .select({
            sequence: messages.sequence,
            role: messages.role,
            status: messages.status,
            content: messages.content,
        })
        .from(messages)
        .leftJoin(projectOperations, eq(projectOperations.id, messages.operationId))
        .leftJoin(
            projectVersions,
            and(
                eq(projectVersions.operationId, messages.operationId),
                versionId === null ? isNull(projectVersions.id) : eq(projectVersions.id, versionId),
            ),
        )
        .where(
            and(
                eq(messages.conversationId, conversationId),
                gt(messages.sequence, prior?.sequence ?? 0n),
                isEffectiveMessage(),
                beforeUnresolvedInput(),
                or(
                    and(eq(messages.role, "user"), or(isNull(messages.operationId), onVersion)),
                    and(eq(projectOperations.kind, "plan"), onVersion),
                    versionId === null ? undefined : eq(projectVersions.id, versionId),
                ),
            ),
        )
        .orderBy(asc(messages.sequence));
    const summaryAnchorId = await loadLatestSummaryAnchorId(db, conversationId, versionId);
    return { newMessages, prior: prior?.structuredFacts, summaryAnchorId };
}

async function readSummaryTargetTx(
    tx: DatabaseExecutor,
    payload: ConversationSummaryJobPayload,
    lockMode: "share" | "update",
) {
    const [project] = await tx
        .select({
            id: projects.id,
            workspaceId: projects.workspaceId,
            versionId: projects.currentVersionId,
        })
        .from(projects)
        .where(eq(projects.publicId, payload.projectPublicId))
        .for("share");
    if (!project) return null;
    const [conversation] = await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(
            and(
                eq(conversations.projectId, project.id),
                eq(conversations.publicId, payload.conversationPublicId),
            ),
        )
        .for(lockMode);
    if (!conversation) return null;
    const boundVersionId = payload.versionId
        ? await resolveBoundVersionId(tx, project.id, payload.versionId)
        : project.versionId;
    if (payload.versionId && boundVersionId === null) return null;
    const delta = await loadSummaryDelta(tx, conversation.id, boundVersionId);
    if (delta.newMessages.length === 0 || (!payload.versionId && delta.newMessages.length < 12)) {
        return null;
    }
    return {
        project,
        conversationId: conversation.id,
        boundVersionId,
        delta,
        maxSeq: delta.newMessages.at(-1)!.sequence,
    };
}

async function runDeterministicSummaryOnly(
    deps: { readonly db: AppDatabase; readonly logger: Logger },
    payload: ConversationSummaryJobPayload,
): Promise<void> {
    const maxSeq = await deps.db.transaction(async (tx) => {
        const prepared = await readSummaryTargetTx(tx, payload, "update");
        if (!prepared) return null;
        const summary = buildDeterministicSummary(
            prepared.delta.newMessages,
            prepared.delta.prior,
            payload.versionId,
        );
        await tx.insert(conversationSummaries).values({
            projectId: prepared.project.id,
            conversationId: prepared.conversationId,
            coveredThroughMessageSeq: prepared.maxSeq,
            boundVersionId: prepared.boundVersionId,
            ...summary,
        });
        return prepared.maxSeq;
    });
    if (maxSeq !== null) {
        deps.logger.info(
            {
                project_id: payload.projectPublicId,
                conversation_id: payload.conversationPublicId,
                covered_through_seq: maxSeq.toString(),
                summary_source: "deterministic_fallback",
            },
            "Persisted conversation summary",
        );
    }
}

async function persistPreparedSummary(
    db: AppDatabase,
    prepared: NonNullable<Awaited<ReturnType<typeof readSummaryTargetTx>>>,
    chosen: { summaryText: string; structuredFacts: Record<string, unknown> },
): Promise<boolean> {
    return db.transaction(async (tx) => {
        const [conv] = await tx
            .select({ id: conversations.id })
            .from(conversations)
            .where(eq(conversations.id, prepared.conversationId))
            .for("update");
        if (!conv) return false;
        const latest = await loadLatestSummaryCursor(tx, conv.id, prepared.boundVersionId);
        if (latest && latest.sequence >= prepared.maxSeq) return false;
        await tx.insert(conversationSummaries).values({
            projectId: prepared.project.id,
            conversationId: conv.id,
            coveredThroughMessageSeq: prepared.maxSeq,
            boundVersionId: prepared.boundVersionId,
            ...chosen,
        });
        return true;
    });
}

export async function processConversationSummaryJob(
    deps: {
        readonly db: AppDatabase;
        readonly env?: BackendEnv;
        readonly logger: Logger;
        readonly gateway?: ModelGateway;
    },
    payload: ConversationSummaryJobPayload,
): Promise<void> {
    if (!deps.env || !hasSummaryModelConfigured(deps.env, deps.gateway)) {
        await runDeterministicSummaryOnly(deps, payload);
        return;
    }
    const prepared = await deps.db.transaction((tx) => readSummaryTargetTx(tx, payload, "share"));
    if (!prepared) return;
    const semantic = await tryBuildSemanticSummary(deps, {
        workspaceId: prepared.project.workspaceId,
        projectId: prepared.project.id,
        projectPublicId: payload.projectPublicId,
        conversationPublicId: payload.conversationPublicId,
        versionId: payload.versionId,
        boundVersionId: prepared.boundVersionId,
        summaryAnchorId: prepared.delta.summaryAnchorId,
        maxSeq: prepared.maxSeq,
        rows: prepared.delta.newMessages,
        prior: prepared.delta.prior,
    });
    if (semantic.status === "skip") return;
    const chosen =
        semantic.status === "built"
            ? semantic.summary
            : buildDeterministicSummary(
                  prepared.delta.newMessages,
                  prepared.delta.prior,
                  payload.versionId,
              );
    const persisted = await persistPreparedSummary(deps.db, prepared, chosen);
    if (persisted) {
        deps.logger.info(
            {
                project_id: payload.projectPublicId,
                conversation_id: payload.conversationPublicId,
                covered_through_seq: prepared.maxSeq.toString(),
                summary_source: chosen.structuredFacts.summarySource,
            },
            "Persisted conversation summary",
        );
    }
}

function renderBrandedThumbnailSvg(
    projectName: string,
    versionNumber: bigint,
    summary: string,
): string {
    const safeName = escapeXml(truncateSnippet(projectName, 44));
    const safeVersion = escapeXml(`v${versionNumber.toString()}`);
    const safeSummary = escapeXml(truncateSnippet(summary || "Verified application build", 96));
    return [
        '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">',
        "  <defs>",
        '    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">',
        '      <stop offset="0%" stop-color="#0f172a"/>',
        '      <stop offset="100%" stop-color="#1e293b"/>',
        "    </linearGradient>",
        "  </defs>",
        '  <rect width="800" height="500" rx="20" fill="url(#bg)"/>',
        '  <rect x="44" y="44" width="712" height="412" rx="14" fill="#111827" stroke="#334155" stroke-width="2"/>',
        '  <circle cx="76" cy="76" r="6" fill="#ef4444"/>',
        '  <circle cx="96" cy="76" r="6" fill="#f59e0b"/>',
        '  <circle cx="116" cy="76" r="6" fill="#22c55e"/>',
        `  <text x="76" y="190" fill="#f8fafc" font-family="system-ui,sans-serif" font-size="36" font-weight="700">${safeName}</text>`,
        `  <rect x="76" y="216" width="88" height="32" rx="16" fill="#2563eb"/>`,
        `  <text x="120" y="238" text-anchor="middle" fill="#ffffff" font-family="system-ui,sans-serif" font-size="16" font-weight="600">${safeVersion}</text>`,
        `  <text x="76" y="296" fill="#cbd5e1" font-family="system-ui,sans-serif" font-size="18">${safeSummary}</text>`,
        "</svg>",
    ].join("\n");
}

async function loadThumbnailTarget(db: AppDatabase, payload: ThumbnailCaptureJobPayload) {
    const [project] = await db
        .select({ id: projects.id, workspaceId: projects.workspaceId, name: projects.name })
        .from(projects)
        .where(eq(projects.publicId, payload.projectPublicId))
        .limit(1);
    if (!project) return null;
    const [version] = await db
        .select({ versionNumber: projectVersions.versionNumber, summary: projectVersions.summary })
        .from(projectVersions)
        .where(
            and(
                eq(projectVersions.projectId, project.id),
                eq(projectVersions.publicId, payload.versionPublicId),
            ),
        )
        .limit(1);
    if (!version) return null;
    return {
        projectId: project.id,
        workspaceId: project.workspaceId,
        projectName: project.name,
        versionNumber: version.versionNumber,
        summary: version.summary,
    };
}

export async function processThumbnailCaptureJob(
    deps: {
        readonly env: BackendEnv;
        readonly db: AppDatabase;
        readonly objectStore: ObjectStore;
        readonly logger: Logger;
    },
    payload: ThumbnailCaptureJobPayload,
): Promise<void> {
    void deps.env;
    const target = await loadThumbnailTarget(deps.db, payload);
    if (!target) {
        deps.logger.warn(payload, "Skipping thumbnail capture: project or version not found");
        return;
    }
    const svg = renderBrandedThumbnailSvg(target.projectName, target.versionNumber, target.summary);
    const buffer = Buffer.from(svg, "utf8");
    const storageKey = await deps.objectStore.put(buffer, "thumbnails");
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const [asset] = await deps.db
        .insert(assets)
        .values({
            publicId: `ast_${nanoid(16)}`,
            workspaceId: target.workspaceId,
            projectId: target.projectId,
            uploadedByUserId: null,
            source: "verification_evidence",
            mimeType: "image/svg+xml",
            originalFilename: `thumbnail-v${target.versionNumber.toString()}.svg`,
            sizeBytes: BigInt(buffer.byteLength),
            sha256,
            storageKey,
            status: "ready",
        })
        .returning({ id: assets.id });
    if (asset) {
        await deps.db
            .update(projects)
            .set({ thumbnailAssetId: asset.id, updatedAt: new Date() })
            .where(eq(projects.id, target.projectId));
    }
    deps.logger.info(
        {
            project_id: payload.projectPublicId,
            version_id: payload.versionPublicId,
            storage_key: storageKey,
        },
        "Stored project version thumbnail asset",
    );
}
