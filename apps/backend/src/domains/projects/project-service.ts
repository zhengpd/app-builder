import { and, desc, eq, ilike, isNotNull, isNull, ne } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { ProjectView } from "@app-builder/contracts";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    auditEvents,
    operationInteractions,
    projectOperations,
    projectRemixGrants,
    projectShares,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { AppError } from "../errors.js";

const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export async function listWorkspaceProjects(
    db: AppDatabase,
    workspaceId: bigint,
    options: { view: ProjectView; q?: string; limit: number },
) {
    const filters = [eq(projects.workspaceId, workspaceId)];
    if (options.view === "home") {
        filters.push(eq(projects.status, "active"), isNull(projects.archivedAt));
    } else if (options.view === "archived") {
        filters.push(eq(projects.status, "active"), isNotNull(projects.archivedAt));
    } else {
        filters.push(eq(projects.status, "trashed"));
    }
    if (options.q) {
        filters.push(ilike(projects.name, `%${options.q}%`));
    }

    const rows = await db
        .select()
        .from(projects)
        .where(and(...filters))
        .orderBy(desc(projects.lastActivityAt), desc(projects.id))
        .limit(options.limit);

    return rows.map((p) => ({
        id: p.publicId,
        name: p.name,
        status: p.status,
        archivedAt: p.archivedAt?.toISOString() ?? null,
        deletedAt: p.deletedAt?.toISOString() ?? null,
        purgeAfter: p.purgeAfter?.toISOString() ?? null,
        thumbnailUrl: null,
        currentVersionNumber: null,
        hasActiveShare: false,
        activeOperation: null,
        lastActivityAt: p.lastActivityAt.toISOString(),
    }));
}

export async function getOwnedProject(
    db: AppDatabase,
    workspaceId: bigint,
    projectPublicId: string,
) {
    const [project] = await db
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);

    if (!project || project.status === "purging") {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    return project;
}

export async function patchOwnedProject(
    db: AppDatabase,
    workspaceId: bigint,
    projectPublicId: string,
    patch: { name?: string; archived?: boolean },
) {
    const project = await getOwnedProject(db, workspaceId, projectPublicId);
    if (project.status !== "active") {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: "Cannot modify a trashed project",
        });
    }
    const now = new Date();
    const [updated] = await db
        .update(projects)
        .set({
            ...(patch.name !== undefined ? { name: patch.name, nameSource: "user" } : {}),
            ...(patch.archived !== undefined ? { archivedAt: patch.archived ? now : null } : {}),
            updatedAt: now,
        })
        .where(eq(projects.id, project.id))
        .returning();
    return updated!;
}

async function cascadeTrashSideEffects(
    tx: DatabaseTransaction,
    projectId: bigint,
    now: Date,
): Promise<void> {
    await tx
        .update(projectShares)
        .set({ revokedAt: now, revokedReason: "project_trashed", updatedAt: now })
        .where(and(eq(projectShares.projectId, projectId), isNull(projectShares.revokedAt)));
    await tx
        .update(projectRemixGrants)
        .set({ revokedAt: now, revokedReason: "project_trashed" })
        .where(
            and(eq(projectRemixGrants.projectId, projectId), isNull(projectRemixGrants.revokedAt)),
        );
    await tx
        .update(projectOperations)
        .set({ status: "cancelling", cancellationRequestedAt: now, updatedAt: now })
        .where(
            and(
                eq(projectOperations.projectId, projectId),
                isNull(projectOperations.finishedAt),
                ne(projectOperations.status, "cancelling"),
            ),
        );
    await tx
        .update(operationInteractions)
        .set({ status: "cancelled", resolvedAt: now, updatedAt: now })
        .where(
            and(
                eq(operationInteractions.projectId, projectId),
                eq(operationInteractions.status, "pending"),
            ),
        );
}

export async function trashOwnedProject(
    db: AppDatabase,
    workspaceId: bigint,
    actorUserId: bigint,
    projectPublicId: string,
) {
    const now = new Date();
    const purgeAfter = new Date(now.getTime() + TRASH_RETENTION_MS);

    return db.transaction(async (tx) => {
        const [project] = await tx
            .select()
            .from(projects)
            .where(
                and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)),
            )
            .for("update");
        if (!project || project.status === "purging") {
            throw new AppError({
                statusCode: 404,
                code: "NOT_FOUND",
                message: "Project not found",
            });
        }
        if (project.status === "trashed") {
            return project;
        }
        const [trashed] = await tx
            .update(projects)
            .set({ status: "trashed", deletedAt: now, purgeAfter, updatedAt: now })
            .where(eq(projects.id, project.id))
            .returning();
        await cascadeTrashSideEffects(tx, project.id, now);
        await tx.insert(auditEvents).values({
            publicId: nanoid(21),
            workspaceId,
            projectId: project.id,
            actorUserId,
            action: "project_trashed",
            targetType: "project",
            targetRef: project.publicId,
            outcome: "succeeded",
            metadata: {},
        });
        return trashed!;
    });
}

export async function restoreTrashedProject(
    db: AppDatabase,
    workspaceId: bigint,
    actorUserId: bigint,
    projectPublicId: string,
) {
    const now = new Date();
    return db.transaction(async (tx) => {
        const [project] = await tx
            .select()
            .from(projects)
            .where(
                and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)),
            )
            .for("update");
        if (!project || project.status !== "trashed") {
            throw new AppError({
                statusCode: 404,
                code: "NOT_FOUND",
                message: "Trashed project not found",
            });
        }
        if (project.purgeAfter && project.purgeAfter.getTime() <= now.getTime()) {
            throw new AppError({
                statusCode: 409,
                code: "NOT_FOUND",
                message: "Project trash retention expired",
            });
        }
        const [restored] = await tx
            .update(projects)
            .set({ status: "active", deletedAt: null, purgeAfter: null, updatedAt: now })
            .where(eq(projects.id, project.id))
            .returning();
        await tx.insert(auditEvents).values({
            publicId: nanoid(21),
            workspaceId,
            projectId: project.id,
            actorUserId,
            action: "project_restored",
            targetType: "project",
            targetRef: project.publicId,
            outcome: "succeeded",
            metadata: {},
        });
        return restored!;
    });
}
