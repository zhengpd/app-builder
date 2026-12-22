import { and, desc, eq, isNull, or } from "drizzle-orm";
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

const DEMO_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
type DemoSession = typeof demoSessions.$inferSelect;
type DemoProject = { id: bigint; currentVersionId: bigint };

function requireActiveShare(share: typeof projectShares.$inferSelect | undefined, now: Date) {
    if (!share || share.revokedAt !== null || (share.expiresAt && share.expiresAt <= now)) {
        throw new AppError({
            statusCode: 410,
            code: "SHARE_REVOKED_OR_EXPIRED",
            message: "Share revoked or expired",
        });
    }
    return share;
}

async function lockDemoShare(tx: DatabaseTransaction, shareToken: string) {
    const tokenHash = sha256Hex(shareToken);
    const [initial] = await tx
        .select()
        .from(projectShares)
        .where(eq(projectShares.tokenHash, tokenHash))
        .limit(1);
    const share = requireActiveShare(initial, new Date());
    const [project] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, share.projectId))
        .for("update");
    const [current] = await tx
        .select()
        .from(projectShares)
        .where(eq(projectShares.id, share.id))
        .limit(1);
    const now = new Date();
    requireActiveShare(current, now);
    if (!project?.currentVersionId || project.status !== "active") {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "No published version" });
    }
    return { share, project: { id: project.id, currentVersionId: project.currentVersionId }, now };
}

async function createDemoEnvironment(tx: DatabaseTransaction, project: DemoProject) {
    const [created] = await tx
        .insert(applicationEnvironments)
        .values({
            publicId: nanoid(21),
            projectId: project.id,
            kind: "share_demo",
            status: "provisioning",
            activeVersionId: project.currentVersionId,
        })
        .returning();
    return created!.id;
}

async function resetOrCreateDemo(
    tx: DatabaseTransaction,
    project: DemoProject,
    shareId: bigint,
    visitorHash: string,
    now: Date,
    existing: DemoSession | undefined,
) {
    const environmentId = await createDemoEnvironment(tx, project);
    const publicId = nanoid(21);
    if (existing) {
        // Keep the prior environment isolated from the new session and its future preview.
        await tx
            .update(applicationEnvironments)
            .set({ expiresAt: now, updatedAt: now })
            .where(eq(applicationEnvironments.id, existing.environmentId));
        await tx
            .update(demoSessions)
            .set({
                publicId,
                environmentId,
                visitorTokenHash: visitorHash,
                autoLoginSuppressed: false,
                status: "active",
                lastAccessedAt: now,
                updatedAt: now,
            })
            .where(eq(demoSessions.id, existing.id));
    } else {
        await tx.insert(demoSessions).values({
            publicId,
            projectId: project.id,
            shareId,
            versionId: project.currentVersionId,
            environmentId,
            visitorTokenHash: visitorHash,
            status: "active",
            lastAccessedAt: now,
        });
    }
    return {
        demoSessionId: publicId,
        autoLoginSuppressed: false,
        ...(existing && { reset: true }),
    };
}

async function findDemoSession(
    tx: DatabaseTransaction,
    shareId: bigint,
    versionId: bigint,
    visitorToken: string,
) {
    // Legacy sessions remain valid only for the exact share and version that created them.
    const legacyHash = sha256Hex(visitorToken);
    const visitorHash = sha256Hex(`share-demo-v1:${shareId}:${versionId}:${visitorToken}`);
    const [existing] = await tx
        .select()
        .from(demoSessions)
        .where(
            and(
                eq(demoSessions.shareId, shareId),
                eq(demoSessions.versionId, versionId),
                or(
                    eq(demoSessions.visitorTokenHash, visitorHash),
                    eq(demoSessions.visitorTokenHash, legacyHash),
                ),
            ),
        )
        .orderBy(desc(demoSessions.id))
        .limit(1)
        .for("update");
    return { visitorHash, existing };
}

export function enterOrLogoutDemoSession(
    db: AppDatabase,
    input: {
        shareToken: string;
        visitorToken: string;
        action: "enter" | "logout";
        reenter?: boolean;
    },
) {
    return db.transaction(async (tx) => {
        const { share, project, now } = await lockDemoShare(tx, input.shareToken);
        const { visitorHash, existing } = await findDemoSession(
            tx,
            share.id,
            project.currentVersionId,
            input.visitorToken,
        );
        if (input.action === "logout") {
            if (existing) {
                await tx
                    .update(demoSessions)
                    .set({ autoLoginSuppressed: true, updatedAt: now })
                    .where(eq(demoSessions.id, existing.id));
            }
            return { autoLoginSuppressed: true };
        }
        if (existing?.autoLoginSuppressed && !input.reenter) {
            return { demoSessionId: existing.publicId, autoLoginSuppressed: true };
        }
        const idle = existing && now.getTime() - existing.lastAccessedAt.getTime() >= DEMO_IDLE_MS;
        if (!existing || existing.status !== "active" || idle) {
            return resetOrCreateDemo(tx, project, share.id, visitorHash, now, existing);
        }
        await tx
            .update(demoSessions)
            .set({
                autoLoginSuppressed: false,
                lastAccessedAt: now,
                updatedAt: now,
            })
            .where(eq(demoSessions.id, existing.id));
        return { demoSessionId: existing.publicId, autoLoginSuppressed: false };
    });
}
