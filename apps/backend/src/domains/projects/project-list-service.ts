import { and, desc, eq, gt, ilike, isNotNull, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { ProjectView } from "@app-builder/contracts";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import {
    assets,
    projectOperations,
    projectShares,
    projectVersions,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { AppError } from "../errors.js";

interface ProjectListOptions {
    view: ProjectView;
    q?: string;
    limit: number;
    cursor?: string;
}

function decodeCursor(value: string): [string, string] {
    try {
        const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
        if (
            Array.isArray(cursor) &&
            cursor.length === 2 &&
            typeof cursor[0] === "string" &&
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor[0]) &&
            new Date(cursor[0]).toISOString() === `${cursor[0].slice(0, 23)}Z` &&
            typeof cursor[1] === "string" &&
            cursor[1].length > 0 &&
            cursor[1].length <= 128
        ) {
            return [cursor[0], cursor[1]];
        }
    } catch {
        // Handle malformed cursors as input errors.
    }
    throw new AppError({
        statusCode: 400,
        code: "VALIDATION_ERROR",
        message: "Invalid project cursor",
    });
}

function projectListFilters(workspaceId: bigint, options: ProjectListOptions) {
    const filters = [eq(projects.workspaceId, workspaceId)];
    if (options.view === "trashed") {
        filters.push(eq(projects.status, "trashed"));
    } else {
        filters.push(eq(projects.status, "active"));
        filters.push(
            options.view === "home" ? isNull(projects.archivedAt) : isNotNull(projects.archivedAt),
        );
    }
    if (options.q) {
        const name = options.q.replace(/[\\%_]/g, "\\$&");
        filters.push(ilike(projects.name, `%${name}%`));
    }
    if (options.cursor !== undefined) {
        const [date, publicId] = decodeCursor(options.cursor);
        filters.push(
            sql`(${projects.lastActivityAt}, ${projects.publicId}) < (${date}::timestamptz, ${publicId})`,
        );
    }
    return and(...filters);
}

function latestActiveOperationId(db: AppDatabase) {
    const latestOp = alias(projectOperations, "latest_active_operation");
    return db
        .select({ id: latestOp.id })
        .from(latestOp)
        .where(and(eq(latestOp.projectId, projects.id), isNull(latestOp.finishedAt)))
        .orderBy(desc(latestOp.createdAt), desc(latestOp.id))
        .limit(1);
}

function queryProjectPage(db: AppDatabase, workspaceId: bigint, options: ProjectListOptions) {
    return db
        .select({
            project: projects,
            // Preserve the database timestamp precision in the keyset, independent of JS Date.
            cursorDate: sql<string>`to_char(${projects.lastActivityAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
            currentVersionNumber: projectVersions.versionNumber,
            shareId: projectShares.id,
            thumbnailId: assets.publicId,
            activeOperation: {
                id: projectOperations.publicId,
                kind: projectOperations.kind,
                status: projectOperations.status,
                phase: projectOperations.phase,
            },
        })
        .from(projects)
        .leftJoin(
            projectVersions,
            and(
                eq(projectVersions.id, projects.currentVersionId),
                eq(projectVersions.projectId, projects.id),
            ),
        )
        .leftJoin(
            projectShares,
            and(
                eq(projectShares.projectId, projects.id),
                isNull(projectShares.revokedAt),
                or(isNull(projectShares.expiresAt), gt(projectShares.expiresAt, sql`now()`)),
            ),
        )
        .leftJoin(
            assets,
            and(
                eq(assets.id, projects.thumbnailAssetId),
                eq(assets.projectId, projects.id),
                eq(assets.workspaceId, projects.workspaceId),
                eq(assets.status, "ready"),
            ),
        )
        .leftJoin(projectOperations, eq(projectOperations.id, latestActiveOperationId(db)))
        .where(projectListFilters(workspaceId, options))
        .orderBy(desc(projects.lastActivityAt), desc(projects.publicId))
        .limit(options.limit + 1);
}

export async function listWorkspaceProjects(
    db: AppDatabase,
    workspaceId: bigint,
    options: ProjectListOptions,
) {
    const rows = await queryProjectPage(db, workspaceId, options);
    const page = rows.slice(0, options.limit);
    const last = page.at(-1);
    const nextCursor =
        last && rows.length > page.length
            ? Buffer.from(JSON.stringify([last.cursorDate, last.project.publicId])).toString(
                  "base64url",
              )
            : null;
    return {
        nextCursor,
        items: page.map(
            ({ project, activeOperation, currentVersionNumber, shareId, thumbnailId }) => ({
                id: project.publicId,
                name: project.name,
                status: project.status,
                archivedAt: project.archivedAt?.toISOString() ?? null,
                deletedAt: project.deletedAt?.toISOString() ?? null,
                purgeAfter: project.purgeAfter?.toISOString() ?? null,
                thumbnailUrl: thumbnailId
                    ? `/api/v1/assets/${encodeURIComponent(thumbnailId)}/content`
                    : null,
                currentVersionNumber:
                    currentVersionNumber === null ? null : Number(currentVersionNumber),
                hasActiveShare: shareId !== null,
                activeOperation,
                lastActivityAt: project.lastActivityAt.toISOString(),
            }),
        ),
    };
}
