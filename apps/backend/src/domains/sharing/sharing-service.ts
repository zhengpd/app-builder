import { and, eq, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { ShareExpiryPreset } from "@app-builder/contracts";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    applicationEnvironments,
    auditEvents,
    demoSessions,
    projectRemixGrants,
    projectShares,
    projects,
} from "../../infrastructure/db/schema/index.js";
import {
    decryptAead,
    deriveHkdfKey,
    encryptAead,
    generateOpaqueToken,
    sha256Hex,
} from "../../infrastructure/crypto.js";
import { AppError } from "../errors.js";

export interface CreateShareInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    expiresIn: ShareExpiryPreset;
    shareSecret: string;
    appOrigin: string;
}

export interface GetShareInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    shareSecret: string;
    appOrigin: string;
}

const EXPIRY_MS: Record<ShareExpiryPreset, number | null> = {
    "1d": 24 * 60 * 60 * 1000,
    "7d": 7 * 24 * 60 * 60 * 1000,
    "30d": 30 * 24 * 60 * 60 * 1000,
    never: null,
};

function shareKey(secret: string): Buffer {
    return deriveHkdfKey(secret, "ab-share-credential-v1", "share-aead");
}

async function revokeExistingShareInTx(
    tx: DatabaseTransaction,
    projectId: bigint,
    reason: string,
    now: Date,
) {
    await tx
        .update(projectShares)
        .set({ revokedAt: now, revokedReason: reason, updatedAt: now })
        .where(and(eq(projectShares.projectId, projectId), isNull(projectShares.revokedAt)));
    await tx
        .update(projectRemixGrants)
        .set({ revokedAt: now, revokedReason: reason })
        .where(
            and(eq(projectRemixGrants.projectId, projectId), isNull(projectRemixGrants.revokedAt)),
        );
}

async function insertShareAndAudit(
    tx: DatabaseTransaction,
    projectId: bigint,
    input: CreateShareInput,
    plainToken: string,
    expiresAt: Date | null,
) {
    const [share] = await tx
        .insert(projectShares)
        .values({
            publicId: nanoid(21),
            projectId,
            createdByUserId: input.userId,
            tokenHash: sha256Hex(plainToken),
            encryptedToken: encryptAead(plainToken, shareKey(input.shareSecret)),
            keyVersion: "v1",
            expiresAt,
        })
        .returning();
    await tx.insert(auditEvents).values({
        publicId: nanoid(21),
        workspaceId: input.workspaceId,
        projectId,
        actorUserId: input.userId,
        action: "share_created",
        targetType: "project_share",
        targetRef: share!.publicId,
        outcome: "succeeded",
        metadata: {},
    });
    return share!.publicId;
}

export async function createOrRotateShare(db: AppDatabase, input: CreateShareInput) {
    const now = new Date();
    const delta = EXPIRY_MS[input.expiresIn];
    const expiresAt = delta === null ? null : new Date(now.getTime() + delta);
    const plainToken = generateOpaqueToken(24);

    const shareId = await db.transaction(async (tx) => {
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
        await revokeExistingShareInTx(tx, project.id, "regenerated", now);
        return insertShareAndAudit(tx, project.id, input, plainToken, expiresAt);
    });

    return {
        shareId,
        shareToken: plainToken,
        shareUrl: `${input.appOrigin}/s/${plainToken}`,
        expiresAt: expiresAt?.toISOString() ?? null,
        remixEnabledVersionId: null,
        createdAt: now.toISOString(),
    };
}

export async function getActiveShareForOwner(db: AppDatabase, input: GetShareInput) {
    const [project] = await db
        .select()
        .from(projects)
        .where(
            and(
                eq(projects.publicId, input.projectPublicId),
                eq(projects.workspaceId, input.workspaceId),
            ),
        )
        .limit(1);
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const [share] = await db
        .select()
        .from(projectShares)
        .where(and(eq(projectShares.projectId, project.id), isNull(projectShares.revokedAt)))
        .limit(1);
    if (!share) {
        return null;
    }
    const plainToken = decryptAead(share.encryptedToken, shareKey(input.shareSecret));
    await db.insert(auditEvents).values({
        publicId: nanoid(21),
        workspaceId: input.workspaceId,
        projectId: project.id,
        actorUserId: input.userId,
        action: "share_link_copied",
        targetType: "project_share",
        targetRef: share.publicId,
        outcome: "succeeded",
        metadata: {},
    });
    return {
        shareId: share.publicId,
        shareUrl: `${input.appOrigin}/s/${plainToken}`,
        expiresAt: share.expiresAt?.toISOString() ?? null,
        remixEnabledVersionId: null,
        createdAt: share.createdAt.toISOString(),
    };
}

export async function revokeProjectShare(
    db: AppDatabase,
    workspaceId: bigint,
    userId: bigint,
    projectPublicId: string,
): Promise<void> {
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
        await revokeExistingShareInTx(tx, project.id, "owner_revoked", now);
        await tx.insert(auditEvents).values({
            publicId: nanoid(21),
            workspaceId,
            projectId: project.id,
            actorUserId: userId,
            action: "share_revoked",
            targetType: "project",
            targetRef: project.publicId,
            outcome: "succeeded",
            metadata: {},
        });
    });
}

async function createDemoSessionForShare(
    db: AppDatabase,
    share: typeof projectShares.$inferSelect,
    visitorHash: string,
    now: Date,
) {
    const [sourceProject] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, share.projectId))
        .limit(1);
    if (!sourceProject?.currentVersionId) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "No published version" });
    }
    const [envRow] = await db
        .insert(applicationEnvironments)
        .values({
            publicId: nanoid(21),
            projectId: sourceProject.id,
            kind: "share_demo",
            status: "ready",
            activeVersionId: sourceProject.currentVersionId,
        })
        .returning();
    const [created] = await db
        .insert(demoSessions)
        .values({
            publicId: nanoid(21),
            projectId: sourceProject.id,
            shareId: share.id,
            versionId: sourceProject.currentVersionId,
            environmentId: envRow!.id,
            visitorTokenHash: visitorHash,
            autoLoginSuppressed: false,
            status: "active",
            lastAccessedAt: now,
        })
        .returning();
    return { demoSessionId: created!.publicId, autoLoginSuppressed: false };
}

export async function enterOrLogoutDemoSession(
    db: AppDatabase,
    input: {
        shareToken: string;
        visitorToken: string;
        action: "enter" | "logout";
        reenter?: boolean;
    },
) {
    const now = new Date();
    const [share] = await db
        .select()
        .from(projectShares)
        .where(eq(projectShares.tokenHash, sha256Hex(input.shareToken)))
        .limit(1);
    if (!share || share.revokedAt !== null || (share.expiresAt && share.expiresAt <= now)) {
        throw new AppError({
            statusCode: 410,
            code: "SHARE_REVOKED_OR_EXPIRED",
            message: "Share revoked or expired",
        });
    }
    const visitorHash = sha256Hex(input.visitorToken);
    const [existing] = await db
        .select()
        .from(demoSessions)
        .where(eq(demoSessions.visitorTokenHash, visitorHash))
        .limit(1);
    if (input.action === "logout") {
        if (existing) {
            await db
                .update(demoSessions)
                .set({ autoLoginSuppressed: true, updatedAt: now })
                .where(eq(demoSessions.id, existing.id));
        }
        return { autoLoginSuppressed: true };
    }
    if (existing) {
        const suppressed = input.reenter ? false : existing.autoLoginSuppressed;
        await db
            .update(demoSessions)
            .set({ autoLoginSuppressed: suppressed, lastAccessedAt: now, updatedAt: now })
            .where(eq(demoSessions.id, existing.id));
        return { demoSessionId: existing.publicId, autoLoginSuppressed: suppressed };
    }
    return createDemoSessionForShare(db, share, visitorHash, now);
}
