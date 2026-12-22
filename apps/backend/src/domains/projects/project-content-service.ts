import { and, desc, eq } from "drizzle-orm";
import type { DatabaseExecutor } from "../../infrastructure/db/tx.js";
import { isNull } from "drizzle-orm";
import {
    acceptanceCriteria,
    artifacts,
    assets,
    projectOperations,
    projectRequirements,
    projectShares,
    projectVersions,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { getAppAdminState } from "../app-admin/app-admin-service.js";
import { AppError } from "../errors.js";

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

export async function getProjectRequirements(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
) {
    const project = await getOwnedProjectRow(db, workspaceId, projectPublicId);
    const requirements = await db
        .select()
        .from(projectRequirements)
        .where(eq(projectRequirements.projectId, project.id))
        .orderBy(desc(projectRequirements.createdAt))
        .limit(500);
    const criteria = await db
        .select()
        .from(acceptanceCriteria)
        .where(eq(acceptanceCriteria.projectId, project.id))
        .orderBy(desc(acceptanceCriteria.createdAt))
        .limit(500);
    return {
        requirements: requirements.map((r) => ({
            id: r.publicId,
            logicalKey: r.logicalKey,
            revision: r.revision,
            title: r.title,
            description: r.description,
            status: r.status,
            changeReason: r.changeReason,
            createdAt: r.createdAt.toISOString(),
        })),
        acceptanceCriteria: criteria.map((c) => ({
            id: c.publicId,
            logicalKey: c.logicalKey,
            revision: c.revision,
            category: c.category,
            severity: c.severity,
            description: c.description,
            status: c.status,
            createdAt: c.createdAt.toISOString(),
        })),
    };
}

export async function listProjectPlans(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
) {
    const project = await getOwnedProjectRow(db, workspaceId, projectPublicId);
    const rows = await db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.projectId, project.id), eq(artifacts.kind, "plan")))
        .orderBy(desc(artifacts.revision), desc(artifacts.id))
        .limit(100);
    return rows.map((row) => ({
        id: row.publicId,
        logicalKey: row.logicalKey,
        revision: row.revision,
        kind: row.kind,
        inputRevision: row.inputRevision,
        createdAt: row.createdAt.toISOString(),
        content: (row.contentJson ?? null) as Record<string, unknown> | null,
    }));
}

export async function getProjectArtifact(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    artifactPublicId: string,
) {
    const project = await getOwnedProjectRow(db, workspaceId, projectPublicId);
    const [row] = await db
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.projectId, project.id), eq(artifacts.publicId, artifactPublicId)))
        .limit(1);
    if (!row) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Artifact not found" });
    }
    return {
        id: row.publicId,
        logicalKey: row.logicalKey,
        revision: row.revision,
        kind: row.kind,
        inputRevision: row.inputRevision,
        createdAt: row.createdAt.toISOString(),
        content: (row.contentJson ?? null) as Record<string, unknown> | null,
        storageKey: row.storageKey,
    };
}
export async function getProjectWorkspaceSnapshot(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
) {
    const project = await getOwnedProjectRow(db, workspaceId, projectPublicId);
    const [currentVer] = project.currentVersionId
        ? await db
              .select()
              .from(projectVersions)
              .where(eq(projectVersions.id, project.currentVersionId))
              .limit(1)
        : [];
    const [activeOp] = await db
        .select({ publicId: projectOperations.publicId })
        .from(projectOperations)
        .where(eq(projectOperations.projectId, project.id))
        .orderBy(desc(projectOperations.id))
        .limit(1);
    const [share] = await db
        .select({ id: projectShares.id })
        .from(projectShares)
        .where(and(eq(projectShares.projectId, project.id), isNull(projectShares.revokedAt)))
        .limit(1);
    const [thumbnail] = project.thumbnailAssetId
        ? await db
              .select({ publicId: assets.publicId })
              .from(assets)
              .where(eq(assets.id, project.thumbnailAssetId))
              .limit(1)
        : [];
    const appAdmin = await getAppAdminState(db, workspaceId, projectPublicId);
    return {
        id: project.publicId,
        name: project.name,
        status: project.status,
        archivedAt: project.archivedAt?.toISOString() ?? null,
        deletedAt: project.deletedAt?.toISOString() ?? null,
        purgeAfter: project.purgeAfter?.toISOString() ?? null,
        currentVersionId: currentVer?.publicId ?? null,
        currentVersionNumber: currentVer ? Number(currentVer.versionNumber) : null,
        thumbnailAssetId: thumbnail?.publicId ?? null,
        activeOperationId: activeOp?.publicId ?? null,
        shareActive: Boolean(share),
        appAdmin,
    };
}
