import { and, eq, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { DatabaseExecutor } from "../../infrastructure/db/tx.js";
import {
    assetRedistributionGrants,
    assets,
    auditEvents,
    projectRemixGrants,
    projectShares,
    projectVersionAssets,
    projectVersions,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { sha256Hex } from "../../infrastructure/crypto.js";
import { AppError } from "../errors.js";

async function getActiveShareByToken(db: DatabaseExecutor, shareToken: string) {
    const now = new Date();
    const [share] = await db
        .select()
        .from(projectShares)
        .where(eq(projectShares.tokenHash, sha256Hex(shareToken)))
        .limit(1);
    if (!share || share.revokedAt !== null || (share.expiresAt && share.expiresAt <= now)) {
        throw new AppError({
            statusCode: 410,
            code: "SHARE_REVOKED_OR_EXPIRED",
            message: "Share revoked or expired",
        });
    }
    return share;
}

export async function getPublicShareInfo(db: DatabaseExecutor, shareToken: string) {
    const share = await getActiveShareByToken(db, shareToken);
    const [project] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, share.projectId))
        .limit(1);
    if (!project?.currentVersionId || project.status !== "active") {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Shared project not available",
        });
    }
    const [ver] = await db
        .select()
        .from(projectVersions)
        .where(eq(projectVersions.id, project.currentVersionId))
        .limit(1);
    const [grant] = await db
        .select()
        .from(projectRemixGrants)
        .where(
            and(
                eq(projectRemixGrants.shareId, share.id),
                eq(projectRemixGrants.versionId, ver!.id),
                isNull(projectRemixGrants.revokedAt),
            ),
        )
        .limit(1);
    return {
        title: project.name,
        currentVersionId: ver!.publicId,
        currentVersionNumber: Number(ver!.versionNumber),
        remixAllowed: Boolean(grant),
        expiresAt: share.expiresAt?.toISOString() ?? null,
    };
}

async function getOwnedVersionRow(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    versionPublicId: string,
) {
    const [project] = await db
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const [ver] = await db
        .select()
        .from(projectVersions)
        .where(
            and(
                eq(projectVersions.projectId, project.id),
                eq(projectVersions.publicId, versionPublicId),
            ),
        )
        .limit(1);
    if (!ver) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Version not found" });
    }
    return { project, ver };
}

async function getRemixGrantState(db: DatabaseExecutor, projectId: bigint, versionId: bigint) {
    const grants = await db
        .select()
        .from(assetRedistributionGrants)
        .where(
            and(
                eq(assetRedistributionGrants.projectId, projectId),
                isNull(assetRedistributionGrants.revokedAt),
            ),
        );
    const [share] = await db
        .select()
        .from(projectShares)
        .where(and(eq(projectShares.projectId, projectId), isNull(projectShares.revokedAt)))
        .limit(1);
    const [remixGrant] = share
        ? await db
              .select()
              .from(projectRemixGrants)
              .where(
                  and(
                      eq(projectRemixGrants.shareId, share.id),
                      eq(projectRemixGrants.versionId, versionId),
                      isNull(projectRemixGrants.revokedAt),
                  ),
              )
              .limit(1)
        : [];
    return { grantedIds: new Set(grants.map((g) => g.assetId)), remixEnabled: Boolean(remixGrant) };
}

export async function listVersionRemixAssets(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    versionPublicId: string,
) {
    const { project, ver } = await getOwnedVersionRow(
        db,
        workspaceId,
        projectPublicId,
        versionPublicId,
    );
    const rows = await db
        .select({ link: projectVersionAssets, asset: assets })
        .from(projectVersionAssets)
        .innerJoin(assets, eq(assets.id, projectVersionAssets.assetId))
        .where(eq(projectVersionAssets.versionId, ver.id));
    const { grantedIds, remixEnabled } = await getRemixGrantState(db, project.id, ver.id);
    const items = rows.map(({ link, asset }) => ({
        assetId: asset.publicId,
        filename: asset.originalFilename,
        usageKind: link.usageKind as "style_reference" | "web_asset" | "issue_screenshot",
        appPath: link.appPath,
        isRequiredForRuntime: link.isRequiredForRuntime,
        redistributionGranted: grantedIds.has(asset.id),
    }));
    return {
        versionId: ver.publicId,
        assets: items,
        missingRequiredAssetIds: items
            .filter((i) => i.isRequiredForRuntime && !i.redistributionGranted)
            .map((i) => i.assetId),
        remixEnabled,
    };
}

export async function revokeVersionRemixGrant(
    db: DatabaseExecutor,
    workspaceId: bigint,
    userId: bigint,
    projectPublicId: string,
) {
    const now = new Date();
    await db.transaction(async (tx) => {
        const [project] = await tx
            .select()
            .from(projects)
            .where(
                and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)),
            )
            .for("update");
        if (!project) {
            throw new AppError({
                statusCode: 404,
                code: "NOT_FOUND",
                message: "Project not found",
            });
        }
        await tx
            .update(projectRemixGrants)
            .set({ revokedAt: now, revokedReason: "owner_revoked" })
            .where(
                and(
                    eq(projectRemixGrants.projectId, project.id),
                    isNull(projectRemixGrants.revokedAt),
                ),
            );
        await tx.insert(auditEvents).values({
            publicId: nanoid(21),
            workspaceId,
            projectId: project.id,
            actorUserId: userId,
            action: "remix_grant_revoked",
            targetType: "project",
            targetRef: project.publicId,
            outcome: "succeeded",
            metadata: {},
        });
    });
}
