import { createHash } from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import type { Logger } from "pino";
import { z } from "zod";
import type { ModelGateway } from "../agents/model-gateway.js";
import type { BackendEnv } from "../config/env.js";
import {
    loadLineageEffectiveMemories,
    persistExtractedMemories,
    type ExtractedMemoryCandidate,
} from "../domains/memory/memory-service.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    agentRuns,
    artifacts,
    messages,
    operationInstructions,
    operationUsageSummaries,
    projectOperations,
    projects,
    projectVersions,
} from "../infrastructure/db/schema/index.js";
import {
    BackgroundJobDuplicateError,
    trackBackgroundModelAttempt,
} from "./background-model-ledger.js";
import { createDefaultModelGateway } from "./orchestration-helpers.js";
import { redactSensitiveToolText } from "./tool-persistence.js";

export const MEMORY_EXTRACT_EVENT_TYPE = "memory.extract";

export interface MemoryExtractionJobPayload {
    readonly projectPublicId: string;
    readonly operationPublicId: string;
    readonly triggerKind: "plan_approval" | "build_delivery";
    readonly versionPublicId?: string;
    readonly planArtifactPublicId?: string;
}

const extractionOutputSchema = z.object({
    additions: z
        .array(
            z.object({
                category: z.enum([
                    "requirement",
                    "constraint",
                    "decision",
                    "architecture",
                    "auth_rule",
                ]),
                content: z.string().trim().min(4).max(240),
                supersedesPublicIds: z.array(z.string().trim().min(1).max(64)).max(6).optional(),
            }),
        )
        .max(6),
});

const SYSTEM_EXTRACTION_PROMPT = [
    "Extract durable project memories (requirements, constraints, auth rules, decisions, architecture) from the delivery context.",
    'Return strict JSON only: {"additions":[{"category":"requirement|constraint|decision|architecture|auth_rule","content":"concise single fact <= 240 chars","supersedesPublicIds":["optional_old_id"]}]}',
    "Do not duplicate existing active memories, do not invent unconfirmed facts, and never include secrets or credentials.",
].join("\n");

export function parseMemoryExtractionJson(
    rawText: string,
): z.infer<typeof extractionOutputSchema> | null {
    const cleaned = rawText
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
        const validated = extractionOutputSchema.safeParse(
            JSON.parse(cleaned.slice(start, end + 1)),
        );
        return validated.success ? validated.data : null;
    } catch {
        return null;
    }
}

function hasConfiguredBackgroundModel(env: BackendEnv, gateway?: ModelGateway): boolean {
    if (gateway) return true;
    const endpoints = JSON.parse(env.AB_MODEL_ENDPOINTS_JSON) as unknown[];
    return (
        env.DEEPSEEK_API_KEY.trim().length > 0 || (Array.isArray(endpoints) && endpoints.length > 0)
    );
}

async function loadExtractionTarget(db: AppDatabase, payload: MemoryExtractionJobPayload) {
    const [project] = await db
        .select({ id: projects.id, workspaceId: projects.workspaceId })
        .from(projects)
        .where(eq(projects.publicId, payload.projectPublicId))
        .limit(1);
    if (!project) return null;
    const [op] = await db
        .select({ id: projectOperations.id, baseVersionId: projectOperations.baseVersionId })
        .from(projectOperations)
        .where(
            and(
                eq(projectOperations.projectId, project.id),
                eq(projectOperations.publicId, payload.operationPublicId),
            ),
        )
        .limit(1);
    if (!op) return null;
    const [versionRow] = payload.versionPublicId
        ? await db
              .select({ id: projectVersions.id, summary: projectVersions.summary })
              .from(projectVersions)
              .where(
                  and(
                      eq(projectVersions.projectId, project.id),
                      eq(projectVersions.publicId, payload.versionPublicId),
                  ),
              )
              .limit(1)
        : [];
    return {
        project,
        opId: op.id,
        targetVersionId: versionRow?.id ?? op.baseVersionId,
        versionSummary: versionRow?.summary ?? "",
    };
}

async function loadPlanArtifactJson(
    db: AppDatabase,
    projectId: bigint,
    opId: bigint,
    approvedPlanArtifactId: bigint | null | undefined,
    planArtifactPublicId?: string,
) {
    if (planArtifactPublicId) {
        const [byPub] = await db
            .select({ contentJson: artifacts.contentJson })
            .from(artifacts)
            .where(
                and(
                    eq(artifacts.projectId, projectId),
                    eq(artifacts.publicId, planArtifactPublicId),
                    eq(artifacts.kind, "plan"),
                ),
            )
            .limit(1);
        if (byPub) return byPub.contentJson;
    }
    if (approvedPlanArtifactId) {
        const [byId] = await db
            .select({ contentJson: artifacts.contentJson })
            .from(artifacts)
            .where(eq(artifacts.id, approvedPlanArtifactId))
            .limit(1);
        if (byId) return byId.contentJson;
    }
    const [byOp] = await db
        .select({ contentJson: artifacts.contentJson })
        .from(artifacts)
        .where(
            and(
                eq(artifacts.projectId, projectId),
                eq(artifacts.sourceOperationId, opId),
                eq(artifacts.kind, "plan"),
            ),
        )
        .orderBy(desc(artifacts.revision), desc(artifacts.id))
        .limit(1);
    return byOp?.contentJson;
}

async function loadExtractionSourceContext(db: AppDatabase, payload: MemoryExtractionJobPayload) {
    const target = await loadExtractionTarget(db, payload);
    if (!target) return null;
    const [run] = await db
        .select({
            approvedPlanArtifactId: agentRuns.approvedPlanArtifactId,
            approvedDesignArtifactId: agentRuns.approvedDesignArtifactId,
        })
        .from(agentRuns)
        .where(eq(agentRuns.operationId, target.opId))
        .limit(1);
    const readDesign = run?.approvedDesignArtifactId
        ? db
              .select({ contentJson: artifacts.contentJson })
              .from(artifacts)
              .where(eq(artifacts.id, run.approvedDesignArtifactId))
              .limit(1)
              .then((r) => r[0]?.contentJson)
        : Promise.resolve(undefined);
    const [planJson, designJson, steers, existingMemories] = await Promise.all([
        loadPlanArtifactJson(
            db,
            target.project.id,
            target.opId,
            run?.approvedPlanArtifactId,
            payload.planArtifactPublicId,
        ),
        readDesign,
        db
            .select({ content: messages.content })
            .from(operationInstructions)
            .innerJoin(messages, eq(messages.id, operationInstructions.messageId))
            .where(
                and(
                    eq(operationInstructions.operationId, target.opId),
                    eq(operationInstructions.status, "merged"),
                ),
            )
            .orderBy(asc(operationInstructions.appliedInputRevision))
            .limit(10),
        loadLineageEffectiveMemories(db, target.project.id, target.targetVersionId),
    ]);
    return {
        ...target,
        planJson,
        designJson,
        steers: steers.map((s) => redactSensitiveToolText(s.content).slice(0, 300)),
        existingMemories: existingMemories.slice(0, 20),
    };
}

function hasExtractableSource(
    ctx: NonNullable<Awaited<ReturnType<typeof loadExtractionSourceContext>>>,
): boolean {
    return Boolean(ctx.versionSummary || ctx.planJson || ctx.designJson || ctx.steers.length > 0);
}

function buildExtractionPrompt(
    ctx: NonNullable<Awaited<ReturnType<typeof loadExtractionSourceContext>>>,
    payload: MemoryExtractionJobPayload,
): string {
    const sections: string[] = [`Trigger: ${payload.triggerKind}`];
    if (ctx.versionSummary) {
        sections.push(
            `Delivery Summary: ${redactSensitiveToolText(ctx.versionSummary).slice(0, 1200)}`,
        );
    }
    if (ctx.planJson) {
        sections.push(
            `Approved Plan: ${redactSensitiveToolText(JSON.stringify(ctx.planJson)).slice(0, 1500)}`,
        );
    }
    if (ctx.designJson) {
        sections.push(
            `Approved Design: ${redactSensitiveToolText(JSON.stringify(ctx.designJson)).slice(0, 1000)}`,
        );
    }
    if (ctx.steers.length > 0) {
        sections.push(`Merged Follow-up Instructions:\n- ${ctx.steers.join("\n- ")}`);
    }
    if (ctx.existingMemories.length > 0) {
        const list = ctx.existingMemories
            .map((m) => `- ${m.publicId} [${m.category}/${m.sourceType}]: ${m.content}`)
            .join("\n");
        sections.push(`Existing Active Lineage Memories:\n${list}`);
    }
    return sections.join("\n\n");
}

function buildBackgroundJobKey(payload: MemoryExtractionJobPayload): string {
    const scope = payload.planArtifactPublicId ?? payload.versionPublicId ?? "base";
    return `mem_ext:${payload.operationPublicId}:${payload.triggerKind}:${scope}`;
}

async function isExtractionAlreadyCompleted(
    db: AppDatabase,
    backgroundJobKey: string,
): Promise<boolean> {
    const [done] = await db
        .select({ outcome: operationUsageSummaries.operationOutcome })
        .from(operationUsageSummaries)
        .where(eq(operationUsageSummaries.backgroundJobKey, backgroundJobKey))
        .limit(1);
    return done?.outcome === "succeeded";
}

function toExtractedCandidates(
    additions: readonly z.infer<typeof extractionOutputSchema>["additions"][number][],
    payload: MemoryExtractionJobPayload,
): ExtractedMemoryCandidate[] {
    const scope =
        payload.planArtifactPublicId ?? payload.versionPublicId ?? payload.operationPublicId;
    return additions.map((item) => {
        const norm = item.content.toLowerCase().replace(/\s+/g, " ").trim();
        const hash = createHash("sha256").update(norm, "utf8").digest("hex").slice(0, 16);
        return {
            category: item.category,
            sourceType: "model_inferred",
            content: item.content,
            dedupeKey: `extract:${scope}:${item.category}:${hash}`,
            sourceRef: {
                operationPublicId: payload.operationPublicId,
                triggerKind: payload.triggerKind,
                ...(payload.versionPublicId ? { versionPublicId: payload.versionPublicId } : {}),
                ...(payload.planArtifactPublicId
                    ? { planArtifactPublicId: payload.planArtifactPublicId }
                    : {}),
            },
            supersedesPublicIds: item.supersedesPublicIds,
        };
    });
}

async function runExtractionCompletion(
    deps: { readonly env: BackendEnv; readonly db: AppDatabase; readonly gateway?: ModelGateway },
    ctx: NonNullable<Awaited<ReturnType<typeof loadExtractionSourceContext>>>,
    payload: MemoryExtractionJobPayload,
    backgroundJobKey: string,
) {
    const gateway = deps.gateway ?? createDefaultModelGateway(deps.env);
    const result = await gateway.complete({
        purpose: "summarization",
        maxOutputTokens: deps.env.AB_BACKGROUND_LLM_MAX_OUTPUT_TOKENS,
        temperature: 0.1,
        messages: [
            { role: "system", content: [{ type: "text", text: SYSTEM_EXTRACTION_PROMPT }] },
            {
                role: "user",
                content: [{ type: "text", text: buildExtractionPrompt(ctx, payload) }],
            },
        ],
        trackAttempt: trackBackgroundModelAttempt({
            db: deps.db,
            env: deps.env,
            workspaceId: ctx.project.workspaceId,
            projectId: ctx.project.id,
            backgroundJobKey,
            operationKind: "memory_extraction",
            skipIfAlreadyRunningOrSucceeded: true,
        }),
    });
    return parseMemoryExtractionJson(result.text);
}

export async function processMemoryExtractionJob(
    deps: {
        readonly env: BackendEnv;
        readonly db: AppDatabase;
        readonly logger: Logger;
        readonly gateway?: ModelGateway;
    },
    payload: MemoryExtractionJobPayload,
): Promise<{ readonly insertedCount: number; readonly supersededCount: number }> {
    if (!hasConfiguredBackgroundModel(deps.env, deps.gateway)) {
        return { insertedCount: 0, supersededCount: 0 };
    }
    const backgroundJobKey = buildBackgroundJobKey(payload);
    if (await isExtractionAlreadyCompleted(deps.db, backgroundJobKey)) {
        return { insertedCount: 0, supersededCount: 0 };
    }
    const ctx = await loadExtractionSourceContext(deps.db, payload);
    if (!ctx || !hasExtractableSource(ctx)) {
        return { insertedCount: 0, supersededCount: 0 };
    }
    try {
        const parsed = await runExtractionCompletion(deps, ctx, payload, backgroundJobKey);
        if (!parsed || parsed.additions.length === 0) {
            return { insertedCount: 0, supersededCount: 0 };
        }
        const outcome = await persistExtractedMemories(deps.db, {
            projectId: ctx.project.id,
            versionId: ctx.targetVersionId,
            candidates: toExtractedCandidates(parsed.additions, payload),
        });
        deps.logger.info(
            {
                project_id: payload.projectPublicId,
                operation_id: payload.operationPublicId,
                ...outcome,
            },
            "Extracted durable project memories",
        );
        return outcome;
    } catch (err) {
        if (err instanceof BackgroundJobDuplicateError) {
            return { insertedCount: 0, supersededCount: 0 };
        }
        deps.logger.warn(
            { err, project_id: payload.projectPublicId, operation_id: payload.operationPublicId },
            "Background memory extraction degraded gracefully",
        );
        return { insertedCount: 0, supersededCount: 0 };
    }
}
