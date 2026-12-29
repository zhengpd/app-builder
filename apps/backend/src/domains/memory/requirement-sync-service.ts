import { createHash } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { DatabaseExecutor } from "../../infrastructure/db/tx.js";
import {
    acceptanceCriteria,
    projectRequirements,
    projectVersions,
} from "../../infrastructure/db/schema/index.js";
import { redactSensitiveToolText } from "../../orchestration/tool-persistence.js";
import { collectVersionLineageBigInts } from "./lineage-helper.js";

export interface SyncRequirementsInput {
    readonly projectId: bigint;
    readonly baseVersionId?: bigint | null;
    readonly introducedInOperationId: bigint | null;
    readonly sourceType: "plan_approval" | "build_delivery";
    readonly sourceRefId?: bigint | null;
    readonly summary: string;
    readonly acceptanceCriteria: readonly string[];
}

interface RequirementUpsertInput {
    readonly projectId: bigint;
    readonly logicalKey: string;
    readonly title: string;
    readonly description: string;
    readonly sourceType: string;
    readonly sourceRefId: bigint | null;
    readonly introducedInOperationId: bigint | null;
    readonly lineageVersionIds: ReadonlySet<string>;
}

function stableSlugKey(prefix: string, text: string): string {
    const normalized = text
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32);
    const digest = createHash("sha256").update(text.trim(), "utf8").digest("hex").slice(0, 10);
    return normalized ? `${prefix}:${normalized}:${digest}` : `${prefix}:${digest}`;
}

function sanitizeLine(raw: string, maxChars: number): string {
    return redactSensitiveToolText(raw).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

async function resolveRequirementBranchState(
    tx: DatabaseExecutor,
    projectId: bigint,
    latest: typeof projectRequirements.$inferSelect,
    currentOperationId: bigint | null,
    lineageVersionIds: ReadonlySet<string>,
): Promise<"uncommitted" | "in_lineage" | "other_branch"> {
    if (
        latest.introducedInOperationId === null ||
        (currentOperationId !== null && latest.introducedInOperationId === currentOperationId)
    ) {
        return "in_lineage";
    }
    const [ver] = await tx
        .select({ id: projectVersions.id })
        .from(projectVersions)
        .where(
            and(
                eq(projectVersions.projectId, projectId),
                eq(projectVersions.operationId, latest.introducedInOperationId),
            ),
        )
        .limit(1);
    if (!ver) return "uncommitted";
    return lineageVersionIds.has(ver.id.toString()) ? "in_lineage" : "other_branch";
}

async function maybeReuseExistingRequirement(
    tx: DatabaseExecutor,
    latest: typeof projectRequirements.$inferSelect,
    input: RequirementUpsertInput,
    branchState: "uncommitted" | "in_lineage" | "other_branch",
): Promise<bigint | null> {
    if (
        latest.status !== "active" ||
        latest.title !== input.title ||
        latest.description !== input.description ||
        branchState === "other_branch"
    ) {
        return null;
    }
    if (
        branchState === "uncommitted" &&
        input.introducedInOperationId !== null &&
        latest.introducedInOperationId !== input.introducedInOperationId
    ) {
        await tx
            .update(projectRequirements)
            .set({ introducedInOperationId: input.introducedInOperationId, updatedAt: new Date() })
            .where(eq(projectRequirements.id, latest.id));
    }
    return latest.id;
}

async function upsertRequirement(
    tx: DatabaseExecutor,
    input: RequirementUpsertInput,
): Promise<bigint> {
    const [latest] = await tx
        .select()
        .from(projectRequirements)
        .where(
            and(
                eq(projectRequirements.projectId, input.projectId),
                eq(projectRequirements.logicalKey, input.logicalKey),
            ),
        )
        .orderBy(desc(projectRequirements.revision))
        .limit(1);
    const branchState = latest
        ? await resolveRequirementBranchState(
              tx,
              input.projectId,
              latest,
              input.introducedInOperationId,
              input.lineageVersionIds,
          )
        : null;
    if (latest && branchState) {
        const reusedId = await maybeReuseExistingRequirement(tx, latest, input, branchState);
        if (reusedId !== null) return reusedId;
    }
    const [created] = await tx
        .insert(projectRequirements)
        .values({
            publicId: nanoid(21),
            projectId: input.projectId,
            logicalKey: input.logicalKey,
            revision: (latest?.revision ?? 0) + 1,
            title: input.title,
            description: input.description,
            sourceType: input.sourceType,
            sourceRefId: input.sourceRefId,
            introducedInOperationId: input.introducedInOperationId,
        })
        .returning({ id: projectRequirements.id });
    if (latest && latest.status === "active" && branchState !== "other_branch") {
        await tx
            .update(projectRequirements)
            .set({ status: "superseded", supersededById: created!.id, updatedAt: new Date() })
            .where(eq(projectRequirements.id, latest.id));
    }
    return created!.id;
}

async function upsertCriterion(
    tx: DatabaseExecutor,
    input: {
        readonly projectId: bigint;
        readonly requirementId: bigint | null;
        readonly logicalKey: string;
        readonly description: string;
    },
): Promise<void> {
    const [latest] = await tx
        .select()
        .from(acceptanceCriteria)
        .where(
            and(
                eq(acceptanceCriteria.projectId, input.projectId),
                eq(acceptanceCriteria.logicalKey, input.logicalKey),
            ),
        )
        .orderBy(desc(acceptanceCriteria.revision))
        .limit(1);
    if (
        latest &&
        latest.status === "active" &&
        latest.description === input.description &&
        latest.requirementId === input.requirementId
    ) {
        return;
    }
    const [created] = await tx
        .insert(acceptanceCriteria)
        .values({
            publicId: nanoid(21),
            projectId: input.projectId,
            requirementId: input.requirementId,
            logicalKey: input.logicalKey,
            revision: (latest?.revision ?? 0) + 1,
            category: "functional",
            severity: "blocking",
            description: input.description,
            assertionSpec: { kind: "business_criterion", description: input.description },
        })
        .returning({ id: acceptanceCriteria.id });
    if (latest && latest.status === "active" && latest.requirementId === input.requirementId) {
        await tx
            .update(acceptanceCriteria)
            .set({ status: "superseded", supersededById: created!.id, updatedAt: new Date() })
            .where(eq(acceptanceCriteria.id, latest.id));
    }
}

export async function syncStructuredRequirements(
    tx: DatabaseExecutor,
    input: SyncRequirementsInput,
): Promise<{ readonly requirementId: bigint | null; readonly criteriaCount: number }> {
    const cleanSummary = sanitizeLine(input.summary, 400);
    const cleanCriteria = [
        ...new Set(input.acceptanceCriteria.map((c) => sanitizeLine(c, 300)).filter(Boolean)),
    ].slice(0, 20);
    if (!cleanSummary && cleanCriteria.length === 0) {
        return { requirementId: null, criteriaCount: 0 };
    }
    await tx.execute(
        sql`SELECT pg_advisory_xact_lock(7101, (${input.projectId} % 2147483647)::int)`,
    );
    const lineage = await collectVersionLineageBigInts(
        tx,
        input.projectId,
        input.baseVersionId ?? null,
    );
    const lineageVersionIds = new Set(lineage.map((id) => id.toString()));
    const title = cleanSummary ? cleanSummary.slice(0, 120) : "Project requirement";
    const description = cleanSummary || cleanCriteria[0]!;
    const requirementId = await upsertRequirement(tx, {
        projectId: input.projectId,
        logicalKey: stableSlugKey("req", title),
        title,
        description,
        sourceType: input.sourceType,
        sourceRefId: input.sourceRefId ?? null,
        introducedInOperationId: input.introducedInOperationId,
        lineageVersionIds,
    });
    for (const criterion of cleanCriteria) {
        await upsertCriterion(tx, {
            projectId: input.projectId,
            requirementId,
            logicalKey: stableSlugKey("ac", criterion),
            description: criterion,
        });
    }
    return { requirementId, criteriaCount: cleanCriteria.length };
}
