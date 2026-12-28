import { and, desc, eq } from "drizzle-orm";
import type { DatabaseExecutor } from "../../infrastructure/db/tx.js";
import {
    acceptanceCriteria,
    deliveryCandidates,
    projectOrigins,
    projectRepositories,
    projectVersions,
    projects,
    verificationResults,
    verificationRuns,
} from "../../infrastructure/db/schema/index.js";
import { attachRuntimeAssetsToExport } from "./version-runtime-assets.js";
import {
    diffRefs,
    exportCleanProject,
    listTreeWithSizes,
    readFileContent,
    refExists,
} from "../../infrastructure/git/bare-repo-manager.js";
import { resolveRepoDir } from "../../infrastructure/git/repo-paths.js";
import { createZipArchive } from "../../infrastructure/git/zip-writer.js";
import { AppError } from "../errors.js";

const MAX_TEXT_FILE_BYTES = 512 * 1024;

type VersionRow = typeof projectVersions.$inferSelect;

async function getOwnedProjectRow(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
) {
    const [project] = await db
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    return project;
}

async function getVersionRow(
    db: DatabaseExecutor,
    projectId: bigint,
    versionPublicId: string,
): Promise<VersionRow> {
    const [ver] = await db
        .select()
        .from(projectVersions)
        .where(
            and(
                eq(projectVersions.projectId, projectId),
                eq(projectVersions.publicId, versionPublicId),
            ),
        )
        .limit(1);
    if (!ver) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Version not found" });
    }
    return ver;
}

/**
 * Resolve the on-disk bare repo holding a commit. Remix copies reference the
 * source repository objects, so fall back to the origin project's repository.
 */
async function resolveRepoForCommit(
    db: DatabaseExecutor,
    dataRoot: string,
    projectId: bigint,
    repositoryId: bigint | null,
    commitOid: string,
): Promise<{ repoDir: string; ref: string }> {
    if (repositoryId) {
        const [repo] = await db
            .select()
            .from(projectRepositories)
            .where(eq(projectRepositories.id, repositoryId))
            .limit(1);
        if (repo) {
            const dir = resolveRepoDir(dataRoot, repo.repositoryKey);
            if (await refExists(dir, commitOid)) {
                return { repoDir: dir, ref: commitOid };
            }
        }
    }
    const [origin] = await db
        .select()
        .from(projectOrigins)
        .where(eq(projectOrigins.projectId, projectId))
        .limit(1);
    if (origin?.sourceProjectId) {
        const [sourceRepo] = await db
            .select()
            .from(projectRepositories)
            .where(eq(projectRepositories.projectId, origin.sourceProjectId))
            .limit(1);
        if (sourceRepo) {
            const dir = resolveRepoDir(dataRoot, sourceRepo.repositoryKey);
            if (await refExists(dir, commitOid)) {
                return { repoDir: dir, ref: commitOid };
            }
        }
    }
    throw new AppError({
        statusCode: 404,
        code: "NOT_FOUND",
        message: "Repository objects not available for this version",
    });
}

export async function listProjectVersions(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
) {
    const project = await getOwnedProjectRow(db, workspaceId, projectPublicId);
    const rows = await db
        .select()
        .from(projectVersions)
        .where(eq(projectVersions.projectId, project.id))
        .orderBy(desc(projectVersions.versionNumber));
    const publicIdByInternal = new Map(rows.map((r) => [r.id, r.publicId]));
    return rows.map((row) => ({
        id: row.publicId,
        versionNumber: Number(row.versionNumber),
        summary: row.summary ?? "",
        baseVersionId: row.baseVersionId
            ? (publicIdByInternal.get(row.baseVersionId) ?? null)
            : null,
        restoredFromVersionId: row.restoredFromVersionId
            ? (publicIdByInternal.get(row.restoredFromVersionId) ?? null)
            : null,
        isCurrent: project.currentVersionId === row.id,
        createdAt: row.createdAt.toISOString(),
    }));
}

async function resolveVersionRef(
    db: DatabaseExecutor,
    dataRoot: string,
    workspaceId: bigint,
    projectPublicId: string,
    versionPublicId: string,
) {
    const project = await getOwnedProjectRow(db, workspaceId, projectPublicId);
    const ver = await getVersionRow(db, project.id, versionPublicId);
    const resolved = await resolveRepoForCommit(
        db,
        dataRoot,
        project.id,
        ver.repositoryId,
        ver.commitOid,
    );
    return { project, ver, ...resolved };
}

async function resolveCandidateRef(
    db: DatabaseExecutor,
    dataRoot: string,
    workspaceId: bigint,
    projectPublicId: string,
    candidatePublicId: string,
) {
    const project = await getOwnedProjectRow(db, workspaceId, projectPublicId);
    const [candidate] = await db
        .select()
        .from(deliveryCandidates)
        .where(
            and(
                eq(deliveryCandidates.projectId, project.id),
                eq(deliveryCandidates.publicId, candidatePublicId),
            ),
        )
        .limit(1);
    if (!candidate) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Candidate not found" });
    }
    const resolved = await resolveRepoForCommit(
        db,
        dataRoot,
        project.id,
        candidate.repositoryId,
        candidate.commitOid,
    );
    return { project, candidate, ...resolved };
}

export async function getVersionTree(
    db: DatabaseExecutor,
    dataRoot: string,
    workspaceId: bigint,
    projectPublicId: string,
    versionPublicId: string,
) {
    const { ver, repoDir, ref } = await resolveVersionRef(
        db,
        dataRoot,
        workspaceId,
        projectPublicId,
        versionPublicId,
    );
    const entries = await listTreeWithSizes(repoDir, ref);
    return { ref: ver.gitRef, entries: entries.map((e) => ({ ...e })) };
}

export async function getCandidateTree(
    db: DatabaseExecutor,
    dataRoot: string,
    workspaceId: bigint,
    projectPublicId: string,
    candidatePublicId: string,
) {
    const { candidate, repoDir, ref } = await resolveCandidateRef(
        db,
        dataRoot,
        workspaceId,
        projectPublicId,
        candidatePublicId,
    );
    const entries = await listTreeWithSizes(repoDir, ref);
    return { ref: candidate.gitRef, entries: entries.map((e) => ({ ...e })) };
}

async function readSourceFile(repoDir: string, ref: string, filePath: string) {
    let content: string;
    try {
        content = await readFileContent(repoDir, ref, filePath);
    } catch {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "File not found" });
    }
    const sizeBytes = Buffer.byteLength(content, "utf8");
    const binaryOrTooLarge = sizeBytes > MAX_TEXT_FILE_BYTES || content.includes("\u0000");
    return {
        path: filePath,
        content: binaryOrTooLarge ? null : content,
        binaryOrTooLarge,
        sizeBytes,
    };
}

export async function getVersionFile(
    db: DatabaseExecutor,
    dataRoot: string,
    workspaceId: bigint,
    projectPublicId: string,
    versionPublicId: string,
    filePath: string,
) {
    const { repoDir, ref } = await resolveVersionRef(
        db,
        dataRoot,
        workspaceId,
        projectPublicId,
        versionPublicId,
    );
    return readSourceFile(repoDir, ref, filePath);
}

export async function getCandidateFile(
    db: DatabaseExecutor,
    dataRoot: string,
    workspaceId: bigint,
    projectPublicId: string,
    candidatePublicId: string,
    filePath: string,
) {
    const { repoDir, ref } = await resolveCandidateRef(
        db,
        dataRoot,
        workspaceId,
        projectPublicId,
        candidatePublicId,
    );
    return readSourceFile(repoDir, ref, filePath);
}

async function diffAgainstEmpty(to: { repoDir: string; ref: string }) {
    const entries = await listTreeWithSizes(to.repoDir, to.ref);
    const files = entries.map((e) => ({ path: e.path, changeType: "added" as const, patch: null }));
    return {
        fromRef: "empty",
        toRef: to.ref,
        files,
        addedCount: files.length,
        modifiedCount: 0,
        deletedCount: 0,
    };
}

export async function getVersionDiff(
    db: DatabaseExecutor,
    dataRoot: string,
    workspaceId: bigint,
    projectPublicId: string,
    query: { fromVersionId?: string; toVersionId?: string; toCandidateId?: string },
) {
    if (!query.toVersionId && !query.toCandidateId) {
        throw new AppError({
            statusCode: 400,
            code: "VALIDATION_ERROR",
            message: "One of toVersionId/toCandidateId is required",
        });
    }
    const to = query.toCandidateId
        ? await resolveCandidateRef(db, dataRoot, workspaceId, projectPublicId, query.toCandidateId)
        : await resolveVersionRef(db, dataRoot, workspaceId, projectPublicId, query.toVersionId!);
    if (!query.fromVersionId) return diffAgainstEmpty(to);
    const from = await resolveVersionRef(
        db,
        dataRoot,
        workspaceId,
        projectPublicId,
        query.fromVersionId,
    );
    const files =
        from.repoDir === to.repoDir
            ? await diffRefs(from.repoDir, from.ref, to.ref)
            : await diffAcrossRepos(from, to);
    const addedCount = files.filter((f) => f.changeType === "added").length;
    const deletedCount = files.filter((f) => f.changeType === "deleted").length;
    return {
        fromRef: from.ref,
        toRef: to.ref,
        files: files.map((f) => ({ ...f })),
        addedCount,
        modifiedCount: files.length - addedCount - deletedCount,
        deletedCount,
    };
}

async function diffAcrossRepos(
    from: { repoDir: string; ref: string },
    to: { repoDir: string; ref: string },
) {
    const [fromEntries, toEntries] = await Promise.all([
        listTreeWithSizes(from.repoDir, from.ref),
        listTreeWithSizes(to.repoDir, to.ref),
    ]);
    const fromPaths = new Set(fromEntries.map((e) => e.path));
    const toPaths = new Set(toEntries.map((e) => e.path));
    return [
        ...[...toPaths].map((p) => ({
            path: p,
            changeType: (fromPaths.has(p) ? "modified" : "added") as
                | "added"
                | "modified"
                | "deleted",
            patch: null,
        })),
        ...[...fromPaths]
            .filter((p) => !toPaths.has(p))
            .map((p) => ({ path: p, changeType: "deleted" as const, patch: null })),
    ];
}

export async function exportVersionZip(
    db: DatabaseExecutor,
    dataRoot: string,
    workspaceId: bigint,
    projectPublicId: string,
    versionPublicId: string,
) {
    const { project, ver, repoDir, ref } = await resolveVersionRef(
        db,
        dataRoot,
        workspaceId,
        projectPublicId,
        versionPublicId,
    );
    const exported = await exportCleanProject({ repoDir, ref });
    const zipFiles = await attachRuntimeAssetsToExport(
        db,
        dataRoot,
        project.id,
        ver.id,
        exported.files,
    );
    const safeName = project.name.replace(/[^\w\u4e00-\u9fff-]+/g, "-").slice(0, 40) || "project";
    return {
        zip: createZipArchive(zipFiles),
        filename: `${safeName}-v${ver.versionNumber.toString()}.zip`,
        excludedPaths: exported.excludedPaths,
        strippedPaths: exported.strippedPaths,
    };
}

function mapOutcome(outcome: string): "passed" | "failed" | "inconclusive" | "not_executed" {
    if (outcome === "passed" || outcome === "failed" || outcome === "inconclusive") return outcome;
    return "not_executed";
}

async function loadQualityForCandidate(db: DatabaseExecutor, candidateId: bigint) {
    const [run] = await db
        .select()
        .from(verificationRuns)
        .where(eq(verificationRuns.candidateId, candidateId))
        .orderBy(desc(verificationRuns.id))
        .limit(1);
    if (!run) return { run: null, items: [] };
    const rows = await db
        .select({ result: verificationResults, criterion: acceptanceCriteria })
        .from(verificationResults)
        .innerJoin(acceptanceCriteria, eq(acceptanceCriteria.id, verificationResults.criterionId))
        .where(eq(verificationResults.verificationRunId, run.id));
    const items = rows.map(({ result, criterion }) => ({
        criterionId: criterion.publicId,
        description: criterion.description,
        severity: criterion.severity,
        outcome: mapOutcome(result.outcome),
        summary: result.summary,
        evidenceRefs: (result.evidenceRefs as string[] | null) ?? [],
        durationMs: result.durationMs === null ? null : Number(result.durationMs),
    }));
    return { run, items };
}

type QualityExecStatus = "queued" | "running" | "completed" | "errored" | "timed_out" | "cancelled";
type QualityCandidateStatus =
    | "created"
    | "building"
    | "verifying"
    | "ready"
    | "rejected"
    | "superseded"
    | "discarded"
    | "committed";
type QualityImpactLevel = "unassessed" | "low" | "high" | "unknown";

function summarizeQuality(
    candidate: typeof deliveryCandidates.$inferSelect | null,
    run: typeof verificationRuns.$inferSelect | null,
    items: Awaited<ReturnType<typeof loadQualityForCandidate>>["items"],
) {
    const count = (outcome: string) => items.filter((i) => i.outcome === outcome).length;
    return {
        candidateId: candidate?.publicId ?? null,
        verificationRunId: run?.publicId ?? null,
        executionStatus: (run?.executionStatus ?? null) as QualityExecStatus | null,
        verdict: (run?.verdict ?? null) as "pending" | "passed" | "failed" | "inconclusive" | null,
        impactLevel: (candidate?.impactLevel ?? "unassessed") as QualityImpactLevel,
        requiresConfirmation: candidate?.requiresConfirmation ?? false,
        candidateStatus: (candidate?.status ?? null) as QualityCandidateStatus | null,
        items,
        passedCount: count("passed"),
        failedCount: count("failed"),
        notExecutedCount: count("not_executed"),
        inconclusiveCount: count("inconclusive"),
    };
}

export async function getCandidateQuality(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    candidatePublicId: string,
) {
    const project = await getOwnedProjectRow(db, workspaceId, projectPublicId);
    const [candidate] = await db
        .select()
        .from(deliveryCandidates)
        .where(
            and(
                eq(deliveryCandidates.projectId, project.id),
                eq(deliveryCandidates.publicId, candidatePublicId),
            ),
        )
        .limit(1);
    if (!candidate) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Candidate not found" });
    }
    const { run, items } = await loadQualityForCandidate(db, candidate.id);
    return summarizeQuality(candidate, run, items);
}

export async function getVersionQuality(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    versionPublicId: string,
) {
    const project = await getOwnedProjectRow(db, workspaceId, projectPublicId);
    const ver = await getVersionRow(db, project.id, versionPublicId);
    const [candidate] = ver.candidateId
        ? await db
              .select()
              .from(deliveryCandidates)
              .where(eq(deliveryCandidates.id, ver.candidateId))
              .limit(1)
        : ver.operationId
          ? await db
                .select()
                .from(deliveryCandidates)
                .where(eq(deliveryCandidates.operationId, ver.operationId))
                .orderBy(desc(deliveryCandidates.id))
                .limit(1)
          : [];
    if (!candidate) return summarizeQuality(null, null, []);
    const { run, items } = await loadQualityForCandidate(db, candidate.id);
    return summarizeQuality(candidate, run, items);
}
