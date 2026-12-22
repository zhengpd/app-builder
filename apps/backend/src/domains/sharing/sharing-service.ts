import { and, desc, eq, isNull, ne, or } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { ShareExpiryPreset } from "@app-builder/contracts";
import type { BackendEnv } from "../../config/env.js";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    applicationEnvironments,
    auditEvents,
    demoSessions,
    projectBuilds,
    projectPreviews,
    projectRemixGrants,
    projectShares,
    projectVersions,
    projects,
} from "../../infrastructure/db/schema/index.js";
import {
    decryptAead,
    deriveHkdfKey,
    encryptAead,
    generateOpaqueToken,
    sha256Hex,
} from "../../infrastructure/crypto.js";
import { signPreviewTicket } from "../../preview-proxy/preview-ticket.js";
import { buildPreviewOriginUrl } from "../previews/preview-service.js";
import { AppError } from "../errors.js";

export interface GetShareInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    shareSecret: string;
    appOrigin: string;
}

export interface CreateShareInput extends GetShareInput {
    expiresIn: ShareExpiryPreset;
}

const EXPIRY_MS: Record<ShareExpiryPreset, number | null> = {
    "1d": 24 * 60 * 60 * 1000,
    "7d": 7 * 24 * 60 * 60 * 1000,
    "30d": 30 * 24 * 60 * 60 * 1000,
    never: null,
};

const shareKey = (secret: string) => deriveHkdfKey(secret, "ab-share-credential-v1", "share-aead");
const projectNotFound = () =>
    new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });

async function findOwnedProject(
    dbOrTx: AppDatabase | DatabaseTransaction,
    workspaceId: bigint,
    projectPublicId: string,
    lock = false,
) {
    const base = dbOrTx
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)));
    const [project] = await (lock ? base.for("update") : base.limit(1));
    if (!project) throw projectNotFound();
    return project;
}

async function recordShareAudit(
    dbOrTx: AppDatabase | DatabaseTransaction,
    entry: {
        workspaceId: bigint;
        projectId: bigint;
        actorUserId: bigint;
        action: string;
        targetType: string;
        targetRef: string;
    },
): Promise<void> {
    await dbOrTx.insert(auditEvents).values({
        publicId: nanoid(21),
        ...entry,
        outcome: "succeeded",
        metadata: {},
    });
}

async function revokeShareDemoPreviews(
    tx: DatabaseTransaction,
    scope: ReturnType<typeof eq>,
    now: Date,
) {
    await tx
        .update(projectPreviews)
        .set({ status: "revoked", updatedAt: now })
        .where(
            and(
                scope,
                eq(projectPreviews.kind, "share_demo"),
                ne(projectPreviews.status, "revoked"),
            ),
        );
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
    await revokeShareDemoPreviews(tx, eq(projectPreviews.projectId, projectId), now);
}

export async function createOrRotateShare(db: AppDatabase, input: CreateShareInput) {
    const now = new Date();
    const delta = EXPIRY_MS[input.expiresIn];
    const expiresAt = delta === null ? null : new Date(now.getTime() + delta);
    const plainToken = generateOpaqueToken(24);

    const shareId = await db.transaction(async (tx) => {
        const project = await findOwnedProject(tx, input.workspaceId, input.projectPublicId, true);
        if (project.status !== "active") throw projectNotFound();
        await revokeExistingShareInTx(tx, project.id, "regenerated", now);
        const [share] = await tx
            .insert(projectShares)
            .values({
                publicId: nanoid(21),
                projectId: project.id,
                createdByUserId: input.userId,
                tokenHash: sha256Hex(plainToken),
                encryptedToken: encryptAead(plainToken, shareKey(input.shareSecret)),
                keyVersion: "v1",
                expiresAt,
            })
            .returning({ publicId: projectShares.publicId });
        await recordShareAudit(tx, {
            workspaceId: input.workspaceId,
            projectId: project.id,
            actorUserId: input.userId,
            action: "share_created",
            targetType: "project_share",
            targetRef: share!.publicId,
        });
        return share!.publicId;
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
    const project = await findOwnedProject(db, input.workspaceId, input.projectPublicId);
    const [share] = await db
        .select()
        .from(projectShares)
        .where(and(eq(projectShares.projectId, project.id), isNull(projectShares.revokedAt)))
        .limit(1);
    if (!share) {
        return null;
    }
    const plainToken = decryptAead(share.encryptedToken, shareKey(input.shareSecret));
    await recordShareAudit(db, {
        workspaceId: input.workspaceId,
        projectId: project.id,
        actorUserId: input.userId,
        action: "share_link_copied",
        targetType: "project_share",
        targetRef: share.publicId,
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
        const project = await findOwnedProject(tx, workspaceId, projectPublicId, true);
        await revokeExistingShareInTx(tx, project.id, "owner_revoked", now);
        await recordShareAudit(tx, {
            workspaceId,
            projectId: project.id,
            actorUserId: userId,
            action: "share_revoked",
            targetType: "project",
            targetRef: project.publicId,
        });
    });
}

const DEMO_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
const DEMO_PREVIEW_ACCESS_TTL_MS = 2 * 60 * 60 * 1000;
const DEMO_PREVIEW_TICKET_TTL_MS = 5 * 60 * 1000;
type DemoSession = typeof demoSessions.$inferSelect;
type DemoProject = { id: bigint; currentVersionId: bigint };

export interface DemoSessionInput {
    shareToken: string;
    visitorToken: string;
    action: "enter" | "logout";
    reenter?: boolean;
    env?: BackendEnv;
}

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

async function findVersionSucceededBuildId(tx: DatabaseTransaction, project: DemoProject) {
    const [build] = await tx
        .select({ id: projectBuilds.id })
        .from(projectVersions)
        .innerJoin(
            projectBuilds,
            and(
                eq(projectBuilds.projectId, project.id),
                eq(projectBuilds.status, "succeeded"),
                or(
                    eq(projectBuilds.operationId, projectVersions.operationId),
                    eq(projectBuilds.commitOid, projectVersions.commitOid),
                ),
            ),
        )
        .where(eq(projectVersions.id, project.currentVersionId))
        .orderBy(desc(projectBuilds.id))
        .limit(1);
    return build?.id ?? null;
}

async function ensureShareDemoPreviewUrl(
    tx: DatabaseTransaction,
    opts: { project: DemoProject; environmentId: bigint; now: Date; env?: BackendEnv },
): Promise<string | undefined> {
    if (!opts.env) return undefined;
    const buildId = await findVersionSucceededBuildId(tx, opts.project);
    if (!buildId) return undefined;
    const [existing] = await tx
        .select({
            publicId: projectPreviews.publicId,
            subdomainLabel: projectPreviews.subdomainLabel,
        })
        .from(projectPreviews)
        .where(
            and(
                eq(projectPreviews.environmentId, opts.environmentId),
                eq(projectPreviews.kind, "share_demo"),
                ne(projectPreviews.status, "revoked"),
                ne(projectPreviews.status, "expired"),
            ),
        )
        .orderBy(desc(projectPreviews.id))
        .limit(1);
    const preview = existing ?? (await insertShareDemoPreview(tx, opts, buildId));
    const originUrl = buildPreviewOriginUrl(opts.env, preview.subdomainLabel);
    const ticket = signPreviewTicket(opts.env.AB_PREVIEW_COOKIE_SECRET, {
        previewId: preview.publicId,
        subdomainLabel: preview.subdomainLabel,
        exp: opts.now.getTime() + DEMO_PREVIEW_TICKET_TTL_MS,
    });
    return `${originUrl}/__ab/exchange?ticket=${encodeURIComponent(ticket)}`;
}

async function insertShareDemoPreview(
    tx: DatabaseTransaction,
    opts: { project: DemoProject; environmentId: bigint; now: Date },
    buildId: bigint,
) {
    const label = `p${nanoid(14)
        .toLowerCase()
        .replaceAll(/[^a-z0-9]/g, "x")}`;
    const [created] = await tx
        .insert(projectPreviews)
        .values({
            publicId: nanoid(21),
            projectId: opts.project.id,
            environmentId: opts.environmentId,
            buildId,
            versionId: opts.project.currentVersionId,
            kind: "share_demo",
            subdomainLabel: label,
            runtimeGeneration: 1n,
            status: "sleeping",
            internalPort: 3000,
            accessExpiresAt: new Date(opts.now.getTime() + DEMO_PREVIEW_ACCESS_TTL_MS),
        })
        .returning({
            publicId: projectPreviews.publicId,
            subdomainLabel: projectPreviews.subdomainLabel,
        });
    return created!;
}

interface ResetDemoOpts {
    project: DemoProject;
    shareId: bigint;
    visitorHash: string;
    now: Date;
    existing?: DemoSession;
}

async function resetOrCreateDemo(tx: DatabaseTransaction, opts: ResetDemoOpts) {
    const { project, shareId, visitorHash, now, existing } = opts;
    const [createdEnv] = await tx
        .insert(applicationEnvironments)
        .values({
            publicId: nanoid(21),
            projectId: project.id,
            kind: "share_demo",
            status: "provisioning",
            activeVersionId: project.currentVersionId,
        })
        .returning({ id: applicationEnvironments.id });
    const environmentId = createdEnv!.id;
    const publicId = nanoid(21);
    if (existing) {
        await tx
            .update(applicationEnvironments)
            .set({ expiresAt: now, updatedAt: now })
            .where(eq(applicationEnvironments.id, existing.environmentId));
        await revokeShareDemoPreviews(
            tx,
            eq(projectPreviews.environmentId, existing.environmentId),
            now,
        );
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
    return { demoSessionId: publicId, environmentId, ...(existing && { reset: true }) };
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

async function runDemoSessionTx(tx: DatabaseTransaction, input: DemoSessionInput) {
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
    const active =
        !existing || existing.status !== "active" || idle
            ? await resetOrCreateDemo(tx, {
                  project,
                  shareId: share.id,
                  visitorHash,
                  now,
                  existing,
              })
            : await touchExistingDemoSession(tx, existing, now);
    const previewUrl = await ensureShareDemoPreviewUrl(tx, {
        project,
        environmentId: active.environmentId,
        now,
        env: input.env,
    });
    return {
        demoSessionId: active.demoSessionId,
        autoLoginSuppressed: false,
        ...(active.reset && { reset: true }),
        ...(previewUrl ? { previewUrl } : {}),
    };
}

async function touchExistingDemoSession(tx: DatabaseTransaction, existing: DemoSession, now: Date) {
    await tx
        .update(demoSessions)
        .set({ autoLoginSuppressed: false, lastAccessedAt: now, updatedAt: now })
        .where(eq(demoSessions.id, existing.id));
    return {
        demoSessionId: existing.publicId,
        environmentId: existing.environmentId,
        reset: false,
    };
}

export function enterOrLogoutDemoSession(db: AppDatabase, input: DemoSessionInput) {
    return db.transaction((tx) => runDemoSessionTx(tx, input));
}

export function createVisitorDemoSession(db: AppDatabase, input: Omit<DemoSessionInput, "action">) {
    return enterOrLogoutDemoSession(db, { ...input, action: "enter" });
}
