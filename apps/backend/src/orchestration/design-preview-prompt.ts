import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { UnifiedMessage } from "../agents/model-gateway.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import { artifacts, messages } from "../infrastructure/db/schema/index.js";
import type { LoadedOpContext } from "./operation-loop.js";

export const designSpecSchema = z.object({
    summary: z.string().trim().min(1).max(600),
    layoutStructure: z.string().trim().min(1).max(1500),
    designTokens: z.record(z.string().trim().min(1).max(160)).default({}),
    pages: z
        .array(
            z.object({
                name: z.string().trim().min(1).max(120),
                route: z.string().trim().min(1).max(120),
                sections: z.array(z.string().trim().min(1).max(160)).max(12).default([]),
                keyComponents: z.array(z.string().trim().min(1).max(160)).max(16).default([]),
            }),
        )
        .min(1)
        .max(8),
    componentStates: z.array(z.string().trim().min(1).max(200)).max(16).default([]),
    mockupPrompt: z.string().trim().min(10).max(2500),
    aspectRatio: z.string().trim().min(1).max(32).optional(),
});

export type DesignSpec = z.infer<typeof designSpecSchema>;

export function designLogicalKey(conversationPublicId: string): string {
    return `design:conv:${conversationPublicId}`;
}

export function extractJsonPayload(rawText: string): unknown {
    const trimmed = rawText.trim();
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1]!.trim() : trimmed;
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    return JSON.parse(start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate);
}

export async function loadDesignHistoryContext(
    db: AppDatabase,
    ctx: LoadedOpContext,
    parentDesignPublicId?: string,
) {
    const logicalKey = designLogicalKey(ctx.conversation.publicId);
    const [priorDesigns, recentUserMessages] = await Promise.all([
        db
            .select({
                publicId: artifacts.publicId,
                revision: artifacts.revision,
                contentJson: artifacts.contentJson,
            })
            .from(artifacts)
            .where(
                and(
                    eq(artifacts.projectId, ctx.project.id),
                    eq(artifacts.logicalKey, logicalKey),
                    eq(artifacts.kind, "design"),
                ),
            )
            .orderBy(asc(artifacts.revision))
            .limit(8),
        db
            .select({ content: messages.content })
            .from(messages)
            .where(
                and(
                    eq(messages.projectId, ctx.project.id),
                    eq(messages.conversationId, ctx.conversation.id),
                    eq(messages.role, "user"),
                ),
            )
            .orderBy(desc(messages.sequence))
            .limit(6),
    ]);
    const parent = parentDesignPublicId
        ? priorDesigns.find((item) => item.publicId === parentDesignPublicId)
        : priorDesigns.at(-1);
    return {
        logicalKey,
        priorDesigns,
        parentDesign: parent ?? null,
        userHistory: recentUserMessages.reverse().map((row) => row.content),
    };
}

const DESIGNER_SYSTEM_PROMPT = [
    "You are the Product Designer for App Builder.",
    "Return ONLY a single strict JSON object matching this schema (no markdown outside JSON):",
    '{"summary":"...","layoutStructure":"...","designTokens":{"primary":"#2563EB","background":"#F8FAFC","surface":"#FFFFFF","text":"#0F172A","typography":"Inter","radius":"12px"},"pages":[{"name":"Main","route":"/","sections":["Header","Grid"],"keyComponents":["Nav","Card"]}],"componentStates":["empty","loading","hover"],"mockupPrompt":"Detailed high-fidelity desktop web UI mockup prompt with layout, palette, typography, crisp proportions, no watermarks, no garbled text.","aspectRatio":"16:9"}',
    "Stay faithful to the user's request. When revising a prior design, explicitly address all criticisms and avoid repeating rejected visual traits.",
].join("\n\n");

export function buildDesignerSpecMessages(
    ctx: LoadedOpContext,
    history: Awaited<ReturnType<typeof loadDesignHistoryContext>>,
    steerNotes: readonly string[],
): UnifiedMessage[] {
    const priorBlock = history.priorDesigns.length
        ? [
              "Previous design revisions in this conversation:",
              ...history.priorDesigns.map((item) => {
                  const json = (item.contentJson ?? {}) as Record<string, unknown>;
                  return `- rev ${item.revision} (${item.publicId}): summary=${String(json.summary ?? "")}; layout=${String(json.layoutStructure ?? "").slice(0, 260)}; tokens=${JSON.stringify(json.designTokens ?? {})}`;
              }),
          ].join("\n")
        : "";
    const userContext = [
        `Project: ${ctx.project.name}`,
        history.userHistory.length > 1
            ? `Recent user messages:\n${history.userHistory.map((m, i) => `${i + 1}. ${m}`).join("\n")}`
            : "",
        priorBlock,
        history.parentDesign
            ? `Target revision being revised: rev ${history.parentDesign.revision} (${history.parentDesign.publicId})`
            : "",
        `Current user request:\n${ctx.userPrompt}`,
        steerNotes.length
            ? `Additional user guidance received before image generation:\n${steerNotes.map((t, i) => `${i + 1}. ${t}`).join("\n")}`
            : "",
    ]
        .filter(Boolean)
        .join("\n\n");

    return [
        { role: "system", content: [{ type: "text", text: DESIGNER_SYSTEM_PROMPT }] },
        { role: "user", content: [{ type: "text", text: userContext }] },
    ];
}
