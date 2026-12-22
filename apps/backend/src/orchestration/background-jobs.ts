import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Logger } from "pino";
import type { BackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    assets,
    conversationSummaries,
    conversations,
    messages,
    projectVersions,
    projects,
} from "../infrastructure/db/schema/index.js";
import type { ObjectStore } from "../infrastructure/storage/local-object-store.js";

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
    if (collapsed.length <= maxLen) {
        return collapsed;
    }
    return `${collapsed.slice(0, maxLen - 1)}…`;
}

function escapeXml(value: string): string {
    return value
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&apos;");
}

function buildDeterministicSummary(
    rows: readonly SummaryMessageRow[],
    versionId?: string,
): { summaryText: string; structuredFacts: Record<string, unknown> } {
    const userGoals = rows
        .filter((row) => row.role === "user")
        .slice(-5)
        .map((row) => truncateSnippet(row.content));
    const keyDecisions = rows
        .filter((row) => row.role === "assistant")
        .slice(-5)
        .map((row) => truncateSnippet(row.content));
    const latestAssistant = [...rows].reverse().find((row) => row.role === "assistant");
    const latestDeliveryStatus = latestAssistant
        ? `${latestAssistant.status}: ${truncateSnippet(latestAssistant.content, 100)}`
        : "in_progress";

    const parts: string[] = [];
    if (userGoals.length > 0) {
        parts.push(`User goals: ${userGoals.join(" | ")}`);
    }
    if (keyDecisions.length > 0) {
        parts.push(`Key decisions: ${keyDecisions.join(" | ")}`);
    }
    parts.push(`Latest status: ${latestDeliveryStatus}`);
    if (versionId) {
        parts.push(`Bound version: ${versionId}`);
    }

    return {
        summaryText: parts.join("\n"),
        structuredFacts: {
            userGoals,
            keyDecisions,
            latestDeliveryStatus,
            messageCount: rows.length,
            versionPublicId: versionId ?? null,
        },
    };
}

async function resolveBoundVersionId(
    db: AppDatabase,
    projectId: bigint,
    versionPublicId?: string,
): Promise<bigint | null> {
    if (!versionPublicId) {
        return null;
    }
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

async function loadConversationContext(
    db: AppDatabase,
    payload: ConversationSummaryJobPayload,
): Promise<{ projectId: bigint; conversationId: bigint; newMessages: SummaryMessageRow[] } | null> {
    const [project] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.publicId, payload.projectPublicId))
        .limit(1);
    if (!project) {
        return null;
    }
    const [conversation] = await db
        .select({ id: conversations.id })
        .from(conversations)
        .where(
            and(
                eq(conversations.projectId, project.id),
                eq(conversations.publicId, payload.conversationPublicId),
            ),
        )
        .limit(1);
    if (!conversation) {
        return null;
    }
    const [latest] = await db
        .select({ coveredThroughMessageSeq: conversationSummaries.coveredThroughMessageSeq })
        .from(conversationSummaries)
        .where(eq(conversationSummaries.conversationId, conversation.id))
        .orderBy(desc(conversationSummaries.coveredThroughMessageSeq))
        .limit(1);
    const lastSeq = latest?.coveredThroughMessageSeq ?? 0n;
    const newMessages = await db
        .select({
            sequence: messages.sequence,
            role: messages.role,
            status: messages.status,
            content: messages.content,
        })
        .from(messages)
        .where(and(eq(messages.conversationId, conversation.id), gt(messages.sequence, lastSeq)))
        .orderBy(asc(messages.sequence));
    return { projectId: project.id, conversationId: conversation.id, newMessages };
}

export async function processConversationSummaryJob(
    deps: { readonly db: AppDatabase; readonly logger: Logger },
    payload: ConversationSummaryJobPayload,
): Promise<void> {
    const ctx = await loadConversationContext(deps.db, payload);
    if (!ctx) {
        deps.logger.warn(payload, "Skipping conversation summary: context not found");
        return;
    }
    if (ctx.newMessages.length < 1) {
        return;
    }
    const maxSeq = ctx.newMessages[ctx.newMessages.length - 1]!.sequence;
    const boundVersionId = await resolveBoundVersionId(deps.db, ctx.projectId, payload.versionId);
    const { summaryText, structuredFacts } = buildDeterministicSummary(
        ctx.newMessages,
        payload.versionId,
    );
    await deps.db.insert(conversationSummaries).values({
        projectId: ctx.projectId,
        conversationId: ctx.conversationId,
        coveredThroughMessageSeq: maxSeq,
        boundVersionId,
        summaryText,
        structuredFacts,
    });
    deps.logger.info(
        {
            project_id: payload.projectPublicId,
            conversation_id: payload.conversationPublicId,
            covered_through_seq: maxSeq.toString(),
        },
        "Persisted conversation summary",
    );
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

async function loadThumbnailTarget(
    db: AppDatabase,
    payload: ThumbnailCaptureJobPayload,
): Promise<{
    projectId: bigint;
    workspaceId: bigint;
    projectName: string;
    versionNumber: bigint;
    summary: string;
} | null> {
    const [project] = await db
        .select({ id: projects.id, workspaceId: projects.workspaceId, name: projects.name })
        .from(projects)
        .where(eq(projects.publicId, payload.projectPublicId))
        .limit(1);
    if (!project) {
        return null;
    }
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
    if (!version) {
        return null;
    }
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
