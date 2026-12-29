import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
    memoryCategorySchema,
    memorySourceTypeSchema,
    type MemoryCategory,
    type MemorySourceType,
    type ProjectMemoryDto,
} from "@app-builder/contracts";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import type { DatabaseExecutor, DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    projectMemories,
    projects,
    projectVersions,
} from "../../infrastructure/db/schema/index.js";
import { redactSensitiveToolText } from "../../orchestration/tool-persistence.js";
import { AppError } from "../errors.js";
import {
    collectVersionLineageBigInts,
    filterLineageEffectiveMemories,
    isMemoryDisabledByUser,
    type LineageMemoryRow,
} from "./lineage-helper.js";
import { compareMemoriesByPriority } from "./memory-projection.js";

export interface ExtractedMemoryCandidate {
    readonly category: Exclude<MemoryCategory, "delivery_summary">;
    readonly sourceType: Exclude<MemorySourceType, "operation">;
    readonly content: string;
    readonly dedupeKey: string;
    readonly sourceRef: Record<string, unknown>;
    readonly supersedesPublicIds?: readonly string[];
}

export interface MemoryQueryInput {
    readonly projectId: bigint;
    readonly baseVersionId: bigint | null;
    readonly query?: string;
    readonly category?: MemoryCategory;
    readonly limit?: number;
}

const MAX_MEMORY_CONTENT_CHARS = 500;
const MAX_QUERY_LIMIT = 8;

function sanitizeMemoryContent(raw: string): string {
    return redactSensitiveToolText(raw)
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_MEMORY_CONTENT_CHARS);
}

export function canSupersedeMemory(
    newSourceType: MemorySourceType,
    existingSourceType: string,
): boolean {
    if (newSourceType === "model_inferred" && existingSourceType === "user_explicit") {
        return false;
    }
    return true;
}

export async function recordInteractionMemory(
    tx: DatabaseExecutor,
    input: {
        readonly projectId: bigint;
        readonly versionId: bigint | null;
        readonly interactionPublicId: string;
        readonly operationPublicId: string;
        readonly kind: "clarification" | "external_api_downgrade";
        readonly promptPayload: unknown;
        readonly decisionPayload: unknown;
    },
): Promise<boolean> {
    const prompt = (input.promptPayload ?? {}) as Record<string, unknown>;
    const decision = (input.decisionPayload ?? {}) as Record<string, unknown>;
    const answerText = String(decision.answer ?? decision.note ?? "").trim();
    const questionText = String(prompt.question ?? "").trim();
    if (input.kind === "clarification" && !answerText) return false;
    const rawContent =
        input.kind === "external_api_downgrade"
            ? `User confirmed external API demo downgrade: ${String(prompt.summary ?? prompt.reason ?? (answerText || "labeled demo data"))}`
            : questionText
              ? `Q: ${questionText} -> A: ${answerText}`
              : answerText;
    const content = sanitizeMemoryContent(rawContent);
    if (!content) return false;
    const category: MemoryCategory =
        input.kind === "external_api_downgrade" ? "constraint" : "decision";
    const inserted = await tx
        .insert(projectMemories)
        .values({
            publicId: nanoid(21),
            projectId: input.projectId,
            versionId: input.versionId,
            category,
            sourceType: "user_explicit",
            sourceRef: {
                interactionPublicId: input.interactionPublicId,
                operationPublicId: input.operationPublicId,
                kind: input.kind,
            },
            content,
            dedupeKey: `interaction:${input.interactionPublicId}`,
        })
        .onConflictDoNothing()
        .returning({ id: projectMemories.id });
    return inserted.length > 0;
}

interface ApplySupersedesInput {
    readonly projectId: bigint;
    readonly newMemoryId: bigint;
    readonly newSourceType: MemorySourceType;
    readonly newSourceRef: Record<string, unknown>;
    readonly candidatePublicIds: readonly string[];
    readonly effectiveIds: ReadonlySet<string>;
    readonly now: Date;
}

async function persistSupersedeUpdatesTx(
    tx: DatabaseTransaction,
    input: ApplySupersedesInput,
    activeIds: readonly bigint[],
    resurrectedIds: readonly string[],
): Promise<void> {
    if (activeIds.length > 0) {
        const guard =
            input.newSourceType === "model_inferred"
                ? ne(projectMemories.sourceType, "user_explicit")
                : undefined;
        await tx
            .update(projectMemories)
            .set({ status: "superseded", supersededById: input.newMemoryId, updatedAt: input.now })
            .where(
                and(
                    eq(projectMemories.projectId, input.projectId),
                    eq(projectMemories.status, "active"),
                    inArray(projectMemories.id, [...activeIds]),
                    guard,
                ),
            );
    }
    if (resurrectedIds.length > 0) {
        await tx
            .update(projectMemories)
            .set({
                sourceRef: { ...input.newSourceRef, supersedesMemoryIds: [...resurrectedIds] },
                updatedAt: input.now,
            })
            .where(eq(projectMemories.id, input.newMemoryId));
    }
}

async function applySupersedesInTx(
    tx: DatabaseTransaction,
    input: ApplySupersedesInput,
): Promise<number> {
    if (input.candidatePublicIds.length === 0) return 0;
    const targets = await tx
        .select({
            id: projectMemories.id,
            sourceType: projectMemories.sourceType,
            status: projectMemories.status,
            sourceRef: projectMemories.sourceRef,
        })
        .from(projectMemories)
        .where(
            and(
                eq(projectMemories.projectId, input.projectId),
                inArray(projectMemories.publicId, [...input.candidatePublicIds]),
            ),
        )
        .for("update");
    const allowed = targets.filter(
        (row) =>
            row.id !== input.newMemoryId &&
            !isMemoryDisabledByUser(row.sourceRef) &&
            canSupersedeMemory(input.newSourceType, row.sourceType),
    );
    const activeIds = allowed.filter((row) => row.status === "active").map((row) => row.id);
    const resurrectedIds = allowed
        .filter((row) => row.status === "superseded" && input.effectiveIds.has(row.id.toString()))
        .map((row) => row.id.toString());
    await persistSupersedeUpdatesTx(tx, input, activeIds, resurrectedIds);
    return activeIds.length + resurrectedIds.length;
}

export async function persistExtractedMemories(
    db: AppDatabase,
    input: {
        readonly projectId: bigint;
        readonly versionId: bigint | null;
        readonly candidates: readonly ExtractedMemoryCandidate[];
    },
): Promise<{ readonly insertedCount: number; readonly supersededCount: number }> {
    const now = new Date();
    return db.transaction(async (tx) => {
        const effective = await loadLineageEffectiveMemories(tx, input.projectId, input.versionId);
        const effectiveIds = new Set(effective.map((row) => row.id.toString()));
        let insertedCount = 0;
        let supersededCount = 0;
        for (const candidate of input.candidates) {
            const category = memoryCategorySchema.parse(candidate.category);
            const sourceType = memorySourceTypeSchema.parse(candidate.sourceType);
            const content = sanitizeMemoryContent(candidate.content);
            if (!content) continue;
            const [inserted] = await tx
                .insert(projectMemories)
                .values({
                    publicId: nanoid(21),
                    projectId: input.projectId,
                    versionId: input.versionId,
                    category,
                    sourceType,
                    sourceRef: candidate.sourceRef,
                    content,
                    dedupeKey: candidate.dedupeKey,
                })
                .onConflictDoNothing()
                .returning({ id: projectMemories.id });
            if (!inserted) continue;
            insertedCount += 1;
            supersededCount += await applySupersedesInTx(tx, {
                projectId: input.projectId,
                newMemoryId: inserted.id,
                newSourceType: sourceType,
                newSourceRef: candidate.sourceRef,
                candidatePublicIds: candidate.supersedesPublicIds ?? [],
                effectiveIds,
                now,
            });
        }
        return { insertedCount, supersededCount };
    });
}

export async function loadLineageEffectiveMemories(
    db: DatabaseExecutor,
    projectId: bigint,
    baseVersionId: bigint | null,
    precomputedLineage?: readonly bigint[],
): Promise<LineageMemoryRow[]> {
    const lineage =
        precomputedLineage ?? (await collectVersionLineageBigInts(db, projectId, baseVersionId));
    const rows = await db
        .select()
        .from(projectMemories)
        .where(eq(projectMemories.projectId, projectId))
        .orderBy(desc(projectMemories.updatedAt), desc(projectMemories.id));
    return filterLineageEffectiveMemories(rows, lineage);
}

export async function queryProjectMemories(
    db: DatabaseExecutor,
    input: MemoryQueryInput,
): Promise<
    Array<{
        readonly id: string;
        readonly category: string;
        readonly sourceType: string;
        readonly content: string;
        readonly versionId: string | null;
    }>
> {
    const effective = await loadLineageEffectiveMemories(db, input.projectId, input.baseVersionId);
    const needle = input.query?.trim().toLowerCase() ?? "";
    const filtered = effective
        .filter((row) => (input.category ? row.category === input.category : true))
        .filter((row) => (needle ? row.content.toLowerCase().includes(needle) : true))
        .sort(compareMemoriesByPriority);
    const limit = Math.min(MAX_QUERY_LIMIT, Math.max(1, input.limit ?? MAX_QUERY_LIMIT));
    return filtered.slice(0, limit).map((row) => ({
        id: row.publicId,
        category: row.category,
        sourceType: row.sourceType,
        content: row.content,
        versionId: row.versionId?.toString() ?? null,
    }));
}

async function resolveOwnedProject(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
) {
    const [project] = await db
        .select({
            id: projects.id,
            status: projects.status,
            currentVersionId: projects.currentVersionId,
        })
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);
    if (!project || project.status === "purging") {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    return project;
}

async function loadVersionMap(
    db: DatabaseExecutor,
    projectId: bigint,
    versionIds: readonly bigint[],
) {
    if (versionIds.length === 0) {
        return new Map<string, { publicId: string; versionNumber: bigint }>();
    }
    const versions = await db
        .select({
            id: projectVersions.id,
            publicId: projectVersions.publicId,
            versionNumber: projectVersions.versionNumber,
        })
        .from(projectVersions)
        .where(
            and(
                eq(projectVersions.projectId, projectId),
                inArray(projectVersions.id, [...versionIds]),
            ),
        );
    return new Map(versions.map((v) => [v.id.toString(), v]));
}

function toProjectMemoryDto(
    row: LineageMemoryRow,
    versionMap: ReadonlyMap<string, { publicId: string; versionNumber: bigint }>,
): ProjectMemoryDto {
    const ver = row.versionId ? versionMap.get(row.versionId.toString()) : undefined;
    const category = memoryCategorySchema.safeParse(row.category);
    const sourceType = memorySourceTypeSchema.safeParse(row.sourceType);
    return {
        id: row.publicId,
        category: category.success ? category.data : "decision",
        sourceType: sourceType.success ? sourceType.data : "model_inferred",
        content: row.content,
        status: "active",
        versionId: ver?.publicId ?? null,
        versionNumber: ver ? Number(ver.versionNumber) : null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
    };
}

export async function listOwnedProjectMemories(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
): Promise<{ readonly memories: ProjectMemoryDto[]; readonly currentVersionId: string | null }> {
    const project = await resolveOwnedProject(db, workspaceId, projectPublicId);
    const effective = await loadLineageEffectiveMemories(db, project.id, project.currentVersionId);
    const versionIds = [
        ...new Set(
            [project.currentVersionId, ...effective.map((row) => row.versionId)].filter(
                (id): id is bigint => id !== null,
            ),
        ),
    ];
    const versionMap = await loadVersionMap(db, project.id, versionIds);
    const sorted = [...effective].sort(compareMemoriesByPriority);
    const currentVer = project.currentVersionId
        ? (versionMap.get(project.currentVersionId.toString())?.publicId ?? null)
        : null;
    return {
        currentVersionId: currentVer,
        memories: sorted.map((row) => toProjectMemoryDto(row, versionMap)),
    };
}

export async function disableOwnedProjectMemory(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    memoryPublicId: string,
): Promise<{ readonly id: string; readonly status: "superseded" }> {
    const project = await resolveOwnedProject(db, workspaceId, projectPublicId);
    if (project.status !== "active") {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: "Cannot modify memories of a trashed project.",
        });
    }
    const [row] = await db
        .select()
        .from(projectMemories)
        .where(
            and(
                eq(projectMemories.projectId, project.id),
                eq(projectMemories.publicId, memoryPublicId),
            ),
        )
        .limit(1);
    if (!row) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Memory not found" });
    }
    if (row.status === "superseded" && isMemoryDisabledByUser(row.sourceRef)) {
        return { id: row.publicId, status: "superseded" };
    }
    const baseRef =
        row.sourceRef && typeof row.sourceRef === "object"
            ? (row.sourceRef as Record<string, unknown>)
            : {};
    await db
        .update(projectMemories)
        .set({
            status: "superseded",
            sourceRef: { ...baseRef, disabledByUser: true, disabledAt: new Date().toISOString() },
            updatedAt: new Date(),
        })
        .where(and(eq(projectMemories.id, row.id), eq(projectMemories.projectId, project.id)));
    return { id: row.publicId, status: "superseded" };
}
