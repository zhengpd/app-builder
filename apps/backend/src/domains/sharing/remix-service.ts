import { and, eq, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import type { DatabaseExecutor, DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    assetRedistributionGrants,
    assets,
    projectOrigins,
    projectRemixGrants,
    projectRepositories,
    projectShares,
    projectVersionAssets,
    projectVersions,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { sha256Hex } from "../../infrastructure/crypto.js";
import type { ObjectStore } from "../../infrastructure/storage/local-object-store.js";
import { AppError } from "../errors.js";

export interface AssetGrantInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    assetPublicId: string;
    granted: boolean;
}

export interface VersionRemixGrantInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    versionPublicId: string;
}

export interface RemixPublicInput {
    shareToken: string;
    expectedVersionId: string;
    targetWorkspaceId: bigint;
    targetUserId: bigint;
    objectStore?: ObjectStore;
}

async function revokeAssetAndRemixGrants(
    tx: DatabaseTransaction,
    projectId: bigint,
    assetId: bigint,
    now: Date,
): Promise<void> {
    await tx
        .update(assetRedistributionGrants)
        .set({ revokedAt: now })
        .where(
            and(
                eq(assetRedistributionGrants.projectId, projectId),
                eq(assetRedistributionGrants.assetId, assetId),
                isNull(assetRedistributionGrants.revokedAt),
            ),
        );
    await tx
        .update(projectRemixGrants)
        .set({ revokedAt: now, revokedReason: "asset_grant_revoked" })
        .where(
            and(eq(projectRemixGrants.projectId, projectId), isNull(projectRemixGrants.revokedAt)),
        );
}

export async function setAssetRedistributionGrant(
    db: AppDatabase,
    input: AssetGrantInput,
): Promise<{ granted: boolean }> {
    const now = new Date();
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
        const [asset] = await tx
            .select()
            .from(assets)
            .where(
                and(
                    eq(assets.publicId, input.assetPublicId),
                    eq(assets.workspaceId, input.workspaceId),
                ),
            )
            .limit(1);
        if (!project || !asset) {
            throw new AppError({
                statusCode: 404,
                code: "NOT_FOUND",
                message: "Project or asset not found",
            });
        }
        if (input.granted) {
            await tx
                .insert(assetRedistributionGrants)
                .values({ projectId: project.id, assetId: asset.id, grantedByUserId: input.userId })
                .onConflictDoNothing();
            return { granted: true };
        }
        await revokeAssetAndRemixGrants(tx, project.id, asset.id, now);
        return { granted: false };
    });
}

async function computeAuthorizedAssetDigest(
    tx: DatabaseTransaction,
    projectId: bigint,
    versionId: bigint,
): Promise<string> {
    const requiredAssets = await tx
        .select({ assetId: projectVersionAssets.assetId, assetPublicId: assets.publicId })
        .from(projectVersionAssets)
        .innerJoin(assets, eq(assets.id, projectVersionAssets.assetId))
        .where(
            and(
                eq(projectVersionAssets.projectId, projectId),
                eq(projectVersionAssets.versionId, versionId),
                eq(projectVersionAssets.isRequiredForRuntime, true),
            ),
        );
    const activeGrants = await tx
        .select({ assetId: assetRedistributionGrants.assetId })
        .from(assetRedistributionGrants)
        .where(
            and(
                eq(assetRedistributionGrants.projectId, projectId),
                isNull(assetRedistributionGrants.revokedAt),
            ),
        );
    const grantedSet = new Set(activeGrants.map((g) => g.assetId));
    const missingAssets = requiredAssets
        .filter((item) => !grantedSet.has(item.assetId))
        .map((item) => item.assetPublicId);
    if (missingAssets.length > 0) {
        throw new AppError({
            statusCode: 409,
            code: "REMIX_ASSETS_UNAUTHORIZED",
            message: "Required runtime assets lack redistribution authorization",
            details: { missingAssets },
        });
    }
    return sha256Hex(
        requiredAssets
            .map((a) => a.assetPublicId)
            .sort()
            .join(","),
    );
}

async function lockShareAndVersion(tx: DatabaseTransaction, input: VersionRemixGrantInput) {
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
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const [share] = await tx
        .select()
        .from(projectShares)
        .where(and(eq(projectShares.projectId, project.id), isNull(projectShares.revokedAt)))
        .for("update");
    const [version] = await tx
        .select()
        .from(projectVersions)
        .where(
            and(
                eq(projectVersions.projectId, project.id),
                eq(projectVersions.publicId, input.versionPublicId),
            ),
        )
        .limit(1);
    if (!share || !version) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Active share or version not found",
        });
    }
    return { project, share, version };
}

export async function grantVersionRemix(db: AppDatabase, input: VersionRemixGrantInput) {
    return db.transaction(async (tx) => {
        const { project, share, version } = await lockShareAndVersion(tx, input);
        const digest = await computeAuthorizedAssetDigest(tx, project.id, version.id);
        const [grant] = await tx
            .insert(projectRemixGrants)
            .values({
                projectId: project.id,
                shareId: share.id,
                versionId: version.id,
                grantedByUserId: input.userId,
                assetManifestDigest: digest,
            })
            .returning();
        return { grantId: Number(grant!.id), versionId: version.publicId };
    });
}

async function assertRemixGrantActive(tx: DatabaseTransaction, shareId: bigint, versionId: bigint) {
    const [grant] = await tx
        .select()
        .from(projectRemixGrants)
        .where(
            and(
                eq(projectRemixGrants.shareId, shareId),
                eq(projectRemixGrants.versionId, versionId),
                isNull(projectRemixGrants.revokedAt),
            ),
        )
        .limit(1);
    if (!grant) {
        throw new AppError({
            statusCode: 403,
            code: "FORBIDDEN",
            message: "Remix is not enabled for this version",
        });
    }
}

async function resolveRemixableSource(
    tx: DatabaseTransaction,
    shareToken: string,
    expectedVersionId: string,
    now: Date,
) {
    const [share] = await tx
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
    const [sourceProject] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, share.projectId))
        .limit(1);
    if (!sourceProject?.currentVersionId) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Shared version not found",
        });
    }
    const [ver] = await tx
        .select()
        .from(projectVersions)
        .where(eq(projectVersions.id, sourceProject.currentVersionId))
        .limit(1);
    if (!ver || ver.publicId !== expectedVersionId) {
        throw new AppError({
            statusCode: 409,
            code: "BASE_VERSION_STALE",
            message: "Shared version changed",
        });
    }
    await assertRemixGrantActive(tx, share.id, ver.id);
    return { share, sourceProject, ver };
}

interface RemixSourceBundle {
    share: typeof projectShares.$inferSelect | null;
    sourceProject: typeof projects.$inferSelect;
    ver: typeof projectVersions.$inferSelect;
}

interface CloneAssetsParams {
    sourceProjectId: bigint;
    sourceVersionId: bigint;
    copyProjectId: bigint;
    copyVersionId: bigint;
    targetWorkspaceId: bigint;
    targetUserId: bigint;
    objectStore?: ObjectStore;
}

async function copySingleRuntimeAssetTx(
    tx: DatabaseTransaction,
    params: CloneAssetsParams,
    link: typeof projectVersionAssets.$inferSelect,
    asset: typeof assets.$inferSelect,
    copiedKeys: string[],
): Promise<void> {
    let nextStorageKey = `remix-copy/${nanoid(24)}`;
    if (params.objectStore?.copy) {
        nextStorageKey = await params.objectStore.copy(asset.storageKey, "remix-copy");
        copiedKeys.push(nextStorageKey);
    } else if (params.objectStore) {
        const blob = await params.objectStore.get(asset.storageKey);
        nextStorageKey = await params.objectStore.put(blob, "remix-copy");
        copiedKeys.push(nextStorageKey);
    }
    const [copiedAsset] = await tx
        .insert(assets)
        .values({
            publicId: nanoid(21),
            workspaceId: params.targetWorkspaceId,
            projectId: params.copyProjectId,
            uploadedByUserId: params.targetUserId,
            source: "remix_copy",
            mimeType: asset.mimeType,
            originalFilename: asset.originalFilename,
            sizeBytes: asset.sizeBytes,
            sha256: asset.sha256,
            storageKey: nextStorageKey,
            status: asset.status,
        })
        .returning();
    await tx.insert(projectVersionAssets).values({
        projectId: params.copyProjectId,
        versionId: params.copyVersionId,
        assetId: copiedAsset!.id,
        usageKind: link.usageKind,
        isRequiredForRuntime: link.isRequiredForRuntime,
        appPath: link.appPath,
    });
}

async function cloneRuntimeVersionAssetsTx(
    tx: DatabaseTransaction,
    params: CloneAssetsParams,
    copiedKeys: string[],
): Promise<void> {
    const sourceLinks = await tx
        .select({ link: projectVersionAssets, asset: assets })
        .from(projectVersionAssets)
        .innerJoin(assets, eq(assets.id, projectVersionAssets.assetId))
        .where(
            and(
                eq(projectVersionAssets.projectId, params.sourceProjectId),
                eq(projectVersionAssets.versionId, params.sourceVersionId),
                eq(projectVersionAssets.isRequiredForRuntime, true),
            ),
        );
    for (const { link, asset } of sourceLinks) {
        await copySingleRuntimeAssetTx(tx, params, link, asset, copiedKeys);
    }
}

async function insertClonedProjectRecordsTx(
    tx: DatabaseTransaction,
    source: RemixSourceBundle,
    input: RemixPublicInput,
    now: Date,
) {
    const [copyProject] = await tx
        .insert(projects)
        .values({
            publicId: nanoid(21),
            workspaceId: input.targetWorkspaceId,
            createdByUserId: input.targetUserId,
            name: `${source.sourceProject.name} (Remix)`,
        })
        .returning();
    const [copyRepo] = await tx
        .insert(projectRepositories)
        .values({ projectId: copyProject!.id, repositoryKey: `repo-${nanoid(16)}` })
        .returning();
    const [copyVer] = await tx
        .insert(projectVersions)
        .values({
            publicId: nanoid(21),
            projectId: copyProject!.id,
            versionNumber: 1n,
            repositoryId: copyRepo!.id,
            commitOid: source.ver.commitOid,
            gitRef: "refs/versions/v1",
            runtimeManifest: source.ver.runtimeManifest,
            summary: `Remixed from v${source.ver.versionNumber.toString()}`,
        })
        .returning();
    await tx
        .update(projects)
        .set({ currentVersionId: copyVer!.id })
        .where(eq(projects.id, copyProject!.id));
    await tx.insert(projectOrigins).values({
        projectId: copyProject!.id,
        originKind: "remix",
        sourceProjectId: source.sourceProject.id,
        sourceVersionId: source.ver.id,
        sourceShareId: source.share?.id ?? null,
        sourceVersionNumber: source.ver.versionNumber,
        copiedAt: now,
    });
    return { copyProject: copyProject!, copyVer: copyVer! };
}

export async function cloneVersionIntoNewProject(
    tx: DatabaseTransaction,
    source: RemixSourceBundle,
    input: RemixPublicInput,
    now: Date,
) {
    const { copyProject, copyVer } = await insertClonedProjectRecordsTx(tx, source, input, now);
    const copiedKeys: string[] = [];
    try {
        await cloneRuntimeVersionAssetsTx(
            tx,
            {
                sourceProjectId: source.sourceProject.id,
                sourceVersionId: source.ver.id,
                copyProjectId: copyProject.id,
                copyVersionId: copyVer.id,
                targetWorkspaceId: input.targetWorkspaceId,
                targetUserId: input.targetUserId,
                objectStore: input.objectStore,
            },
            copiedKeys,
        );
    } catch (error) {
        for (const key of copiedKeys) {
            await input.objectStore?.remove(key).catch(() => {});
        }
        throw error;
    }
    return { projectId: copyProject.publicId, versionId: copyVer.publicId };
}

export async function remixPublicShare(db: AppDatabase, input: RemixPublicInput) {
    const now = new Date();
    return db.transaction(async (tx) => {
        const source = await resolveRemixableSource(
            tx,
            input.shareToken,
            input.expectedVersionId,
            now,
        );
        return cloneVersionIntoNewProject(tx, source, input, now);
    });
}

export interface RemixOwnInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    sourceVersionPublicId: string;
    objectStore?: ObjectStore;
}

async function loadOwnRemixSource(tx: DatabaseTransaction, input: RemixOwnInput) {
    const [sourceProject] = await tx
        .select()
        .from(projects)
        .where(
            and(
                eq(projects.publicId, input.projectPublicId),
                eq(projects.workspaceId, input.workspaceId),
            ),
        )
        .limit(1);
    if (!sourceProject || sourceProject.status !== "active") {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const [ver] = await tx
        .select()
        .from(projectVersions)
        .where(
            and(
                eq(projectVersions.projectId, sourceProject.id),
                eq(projectVersions.publicId, input.sourceVersionPublicId),
            ),
        )
        .limit(1);
    if (!ver) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Source version not found",
        });
    }
    const [share] = await tx
        .select()
        .from(projectShares)
        .where(eq(projectShares.projectId, sourceProject.id))
        .limit(1);
    return { share: share ?? null, sourceProject, ver };
}

/** Owner remix: fork any own version into a brand-new independent project. */
export async function remixOwnProject(db: DatabaseExecutor, input: RemixOwnInput) {
    const now = new Date();
    return db.transaction(async (tx) => {
        const source = await loadOwnRemixSource(tx, input);
        return cloneVersionIntoNewProject(
            tx,
            source,
            {
                shareToken: "",
                expectedVersionId: source.ver.publicId,
                targetWorkspaceId: input.workspaceId,
                targetUserId: input.userId,
                objectStore: input.objectStore,
            },
            now,
        );
    });
}
