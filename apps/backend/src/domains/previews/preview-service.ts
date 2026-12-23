import { and, desc, eq, ne } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { BackendEnv } from "../../config/env.js";
import type { DatabaseExecutor, DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    applicationEnvironments,
    deliveryCandidates,
    projectBuilds,
    projectPreviews,
    projectVersions,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { AppError } from "../errors.js";
import { signPreviewTicket } from "../../preview-proxy/preview-ticket.js";
import { createHistoricalPreviewEnvironment } from "../versions/restore-service.js";

type PreviewKind = "owner_current" | "candidate" | "historical" | "share_demo";
type PreviewRow = typeof projectPreviews.$inferSelect;

const PREVIEW_ACCESS_TTL_MS = 2 * 60 * 60 * 1000;
const PREVIEW_TICKET_TTL_MS = 5 * 60 * 1000;

export function buildPreviewOriginUrl(env: BackendEnv, subdomainLabel: string): string {
    const port = env.NODE_ENV === "production" ? "" : `:${env.AB_PREVIEW_PROXY_PORT}`;
    const scheme = new URL(env.AB_APP_ORIGIN).protocol === "http:" ? "http" : "https";
    return `${scheme}://${subdomainLabel}.${env.AB_PREVIEW_BASE_DOMAIN}${port}`;
}

function toPreviewDto(
    row: PreviewRow,
    env: BackendEnv,
    versionPub: string | null,
    candidatePub: string | null,
) {
    const originUrl = buildPreviewOriginUrl(env, row.subdomainLabel);
    const ticket = signPreviewTicket(env.AB_PREVIEW_COOKIE_SECRET, {
        previewId: row.publicId,
        subdomainLabel: row.subdomainLabel,
        exp: Date.now() + PREVIEW_TICKET_TTL_MS,
    });
    return {
        previewId: row.publicId,
        kind: row.kind as PreviewKind,
        status: row.status as "starting" | "ready" | "sleeping" | "expired" | "failed" | "revoked",
        originUrl,
        exchangeUrl: `${originUrl}/__ab/exchange?ticket=${encodeURIComponent(ticket)}`,
        runtimeGeneration: Number(row.runtimeGeneration),
        versionId: versionPub,
        candidateId: candidatePub,
        accessExpiresAt: row.accessExpiresAt?.toISOString() ?? null,
        lastAccessedAt: row.lastAccessedAt.toISOString(),
    };
}

async function latestSucceededBuild(tx: DatabaseTransaction, operationId: bigint) {
    const [build] = await tx
        .select()
        .from(projectBuilds)
        .where(
            and(eq(projectBuilds.operationId, operationId), eq(projectBuilds.status, "succeeded")),
        )
        .orderBy(desc(projectBuilds.id))
        .limit(1);
    return build ?? null;
}

async function insertPreviewRow(
    tx: DatabaseTransaction,
    input: {
        projectId: bigint;
        environmentId: bigint;
        buildId: bigint;
        versionId: bigint | null;
        candidateId: bigint | null;
        kind: PreviewKind;
        runtimeGeneration: bigint;
    },
) {
    const [row] = await tx
        .insert(projectPreviews)
        .values({
            publicId: nanoid(21),
            projectId: input.projectId,
            environmentId: input.environmentId,
            buildId: input.buildId,
            versionId: input.versionId,
            candidateId: input.candidateId,
            kind: input.kind,
            subdomainLabel: `p${nanoid(14)
                .toLowerCase()
                .replaceAll(/[^a-z0-9]/g, "x")}`,
            runtimeGeneration: input.runtimeGeneration,
            status: "sleeping",
            internalPort: 3000,
            accessExpiresAt: new Date(Date.now() + PREVIEW_ACCESS_TTL_MS),
        })
        .returning();
    return row!;
}

async function ensureOwnerEnvironment(
    tx: DatabaseTransaction,
    projectId: bigint,
    versionId: bigint,
) {
    const [existing] = await tx
        .select()
        .from(applicationEnvironments)
        .where(
            and(
                eq(applicationEnvironments.projectId, projectId),
                eq(applicationEnvironments.kind, "owner_preview"),
                ne(applicationEnvironments.status, "deleted"),
            ),
        )
        .limit(1);
    if (existing) {
        return existing;
    }
    const [created] = await tx
        .insert(applicationEnvironments)
        .values({
            publicId: nanoid(21),
            projectId,
            kind: "owner_preview",
            status: "ready",
            activeVersionId: versionId,
        })
        .returning();
    return created!;
}

type ProjectRow = typeof projects.$inferSelect;

async function requireRunnableBuild(
    tx: DatabaseTransaction,
    operationId: bigint | null,
    message: string,
) {
    const build = operationId ? await latestSucceededBuild(tx, operationId) : null;
    if (!build) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message });
    }
    return build;
}

async function createOwnerCurrentPreview(
    tx: DatabaseTransaction,
    project: ProjectRow,
    env: BackendEnv,
) {
    if (!project.currentVersionId) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "No published version to preview",
        });
    }
    const [ver] = await tx
        .select()
        .from(projectVersions)
        .where(eq(projectVersions.id, project.currentVersionId))
        .limit(1);
    const build = await requireRunnableBuild(
        tx,
        ver!.operationId,
        "No runnable build for the current version",
    );
    const envRow = await ensureOwnerEnvironment(tx, project.id, ver!.id);
    const preview = await insertPreviewRow(tx, {
        projectId: project.id,
        environmentId: envRow.id,
        buildId: build.id,
        versionId: ver!.id,
        candidateId: null,
        kind: "owner_current",
        runtimeGeneration: envRow.runtimeGeneration,
    });
    return toPreviewDto(preview, env, ver!.publicId, null);
}

async function getVersionByPublicId(
    tx: DatabaseTransaction,
    projectId: bigint,
    versionPublicId: string,
) {
    const [ver] = await tx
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

async function createHistoricalPreview(
    tx: DatabaseTransaction,
    project: ProjectRow,
    env: BackendEnv,
    versionPublicId: string | undefined,
) {
    if (!versionPublicId) {
        throw new AppError({
            statusCode: 400,
            code: "VALIDATION_ERROR",
            message: "versionId is required for historical preview",
        });
    }
    const ver = await getVersionByPublicId(tx, project.id, versionPublicId);
    const build = await requireRunnableBuild(
        tx,
        ver.operationId,
        "No runnable build for this version",
    );
    const historical = await createHistoricalPreviewEnvironment(tx, {
        projectId: project.id,
        versionId: ver.id,
    });
    const [envRow] = await tx
        .select()
        .from(applicationEnvironments)
        .where(eq(applicationEnvironments.publicId, historical.environmentId))
        .limit(1);
    const preview = await insertPreviewRow(tx, {
        projectId: project.id,
        environmentId: envRow!.id,
        buildId: build.id,
        versionId: ver.id,
        candidateId: null,
        kind: "historical",
        runtimeGeneration: envRow!.runtimeGeneration,
    });
    return toPreviewDto(preview, env, ver.publicId, null);
}

async function insertCandidateEnvironment(
    tx: DatabaseTransaction,
    project: ProjectRow,
    candidate: typeof deliveryCandidates.$inferSelect,
) {
    const [envRow] = await tx
        .insert(applicationEnvironments)
        .values({
            publicId: nanoid(21),
            projectId: project.id,
            kind: "candidate_preview",
            status: "ready",
            activeVersionId: candidate.baseVersionId,
            expiresAt: new Date(Date.now() + PREVIEW_ACCESS_TTL_MS),
        })
        .returning();
    return envRow!;
}

async function createCandidatePreview(
    tx: DatabaseTransaction,
    project: ProjectRow,
    env: BackendEnv,
    candidatePublicId: string | undefined,
) {
    if (!candidatePublicId) {
        throw new AppError({
            statusCode: 400,
            code: "VALIDATION_ERROR",
            message: "candidateId is required for candidate preview",
        });
    }
    const [candidate] = await tx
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
    const build = await requireRunnableBuild(
        tx,
        candidate.operationId,
        "No runnable build for this candidate",
    );
    const envRow = await insertCandidateEnvironment(tx, project, candidate);
    const preview = await insertPreviewRow(tx, {
        projectId: project.id,
        environmentId: envRow!.id,
        buildId: build.id,
        versionId: candidate.baseVersionId,
        candidateId: candidate.id,
        kind: "candidate",
        runtimeGeneration: envRow!.runtimeGeneration,
    });
    return toPreviewDto(preview, env, null, candidate.publicId);
}

export async function createPreviewSession(
    db: DatabaseExecutor,
    env: BackendEnv,
    input: {
        workspaceId: bigint;
        projectPublicId: string;
        kind: PreviewKind;
        versionId?: string;
        candidateId?: string;
    },
) {
    return db.transaction(async (tx) => {
        const [project] = await tx
            .select()
            .from(projects)
            .where(
                and(
                    eq(projects.publicId, input.projectPublicId),
                    eq(projects.workspaceId, input.workspaceId),
                ),
            )
            .for("update");
        if (!project || project.status !== "active") {
            throw new AppError({
                statusCode: 404,
                code: "NOT_FOUND",
                message: "Project not found",
            });
        }
        if (input.kind === "owner_current") {
            return createOwnerCurrentPreview(tx, project, env);
        }
        if (input.kind === "historical") {
            return createHistoricalPreview(tx, project, env, input.versionId);
        }
        return createCandidatePreview(tx, project, env, input.candidateId);
    });
}

export async function getPreviewDetail(
    db: DatabaseExecutor,
    env: BackendEnv,
    workspaceId: bigint,
    projectPublicId: string,
    previewPublicId: string,
) {
    const [project] = await db
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const [preview] = await db
        .select()
        .from(projectPreviews)
        .where(
            and(
                eq(projectPreviews.projectId, project.id),
                eq(projectPreviews.publicId, previewPublicId),
            ),
        )
        .limit(1);
    if (!preview) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Preview not found" });
    }
    const versionPub = preview.versionId
        ? ((
              await db
                  .select({ publicId: projectVersions.publicId })
                  .from(projectVersions)
                  .where(eq(projectVersions.id, preview.versionId))
                  .limit(1)
          )[0]?.publicId ?? null)
        : null;
    const candidatePub = preview.candidateId
        ? ((
              await db
                  .select({ publicId: deliveryCandidates.publicId })
                  .from(deliveryCandidates)
                  .where(eq(deliveryCandidates.id, preview.candidateId))
                  .limit(1)
          )[0]?.publicId ?? null)
        : null;
    return toPreviewDto(preview, env, versionPub, candidatePub);
}
