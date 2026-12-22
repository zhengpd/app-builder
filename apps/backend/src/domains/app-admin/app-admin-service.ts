import { and, desc, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { DatabaseExecutor } from "../../infrastructure/db/tx.js";
import {
    applicationEnvironments,
    auditEvents,
    projectVersions,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { sha256Hex } from "../../infrastructure/crypto.js";
import { AppError } from "../errors.js";

/**
 * App admin lifecycle. The generated application owns its `users` table inside
 * its private SQLite; the platform records admin intent (initialize / reset)
 * and forwards the credential hash to the runtime at sandbox handover. Until a
 * live sandbox is attached the result is marked `pending_runtime`.
 */

interface AdminState {
    authEnabled: boolean;
    hasAdmin: boolean;
    lastResetAt: string | null;
    adminEmail: string | null;
}

async function getOwnedProject(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
    lockForMutation = false,
) {
    const query = db
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);
    const [project] = await (lockForMutation ? query.for("update") : query);
    if (!project || project.status !== "active") {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    return project;
}

async function readAdminState(db: DatabaseExecutor, projectId: bigint): Promise<AdminState> {
    let authEnabled = false;
    const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    if (project?.currentVersionId) {
        const [ver] = await db
            .select()
            .from(projectVersions)
            .where(eq(projectVersions.id, project.currentVersionId))
            .limit(1);
        const manifest = (ver?.runtimeManifest ?? {}) as Record<string, unknown>;
        const auth = manifest.auth as Record<string, unknown> | undefined;
        authEnabled = auth?.enabled === true;
    }
    const [bootstrap] = await db
        .select()
        .from(auditEvents)
        .where(
            and(
                eq(auditEvents.projectId, projectId),
                eq(auditEvents.action, "app_admin_bootstrapped"),
            ),
        )
        .orderBy(desc(auditEvents.id))
        .limit(1);
    const [reset] = await db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.projectId, projectId), eq(auditEvents.action, "app_admin_reset")))
        .orderBy(desc(auditEvents.id))
        .limit(1);
    return {
        authEnabled,
        hasAdmin: Boolean(bootstrap),
        lastResetAt: reset?.createdAt.toISOString() ?? null,
        adminEmail:
            ((bootstrap?.metadata as Record<string, unknown> | undefined)?.email as string) ?? null,
    };
}

async function runtimeAttached(db: DatabaseExecutor, projectId: bigint): Promise<boolean> {
    const [envRow] = await db
        .select()
        .from(applicationEnvironments)
        .where(
            and(
                eq(applicationEnvironments.projectId, projectId),
                eq(applicationEnvironments.kind, "owner_preview"),
            ),
        )
        .limit(1);
    return Boolean(envRow?.activeSandboxId);
}

function hashAdminPassword(password: string, secret: string): string {
    return sha256Hex(`ab-app-admin-v1:${secret}:${password}`);
}

export async function getAppAdminState(
    db: DatabaseExecutor,
    workspaceId: bigint,
    projectPublicId: string,
) {
    const project = await getOwnedProject(db, workspaceId, projectPublicId);
    const state = await readAdminState(db, project.id);
    return {
        authEnabled: state.authEnabled,
        hasAdmin: state.hasAdmin,
        lastResetAt: state.lastResetAt,
    };
}

export async function bootstrapAppAdmin(
    db: DatabaseExecutor,
    input: {
        workspaceId: bigint;
        userId: bigint;
        projectPublicId: string;
        email: string;
        password: string;
        credentialSecret: string;
    },
) {
    return db.transaction(async (tx) => {
        const project = await getOwnedProject(tx, input.workspaceId, input.projectPublicId, true);
        const state = await readAdminState(tx, project.id);
        if (state.hasAdmin) {
            throw new AppError({
                statusCode: 409,
                code: "PROJECT_WRITE_LOCKED",
                message: "Admin already initialized; use reset instead",
            });
        }
        await tx.insert(auditEvents).values({
            publicId: nanoid(21),
            workspaceId: input.workspaceId,
            projectId: project.id,
            actorUserId: input.userId,
            action: "app_admin_bootstrapped",
            targetType: "project",
            targetRef: project.publicId,
            outcome: "succeeded",
            metadata: {
                email: input.email,
                passwordHash: hashAdminPassword(input.password, input.credentialSecret),
            },
        });
        const attached = await runtimeAttached(tx, project.id);
        return {
            authEnabled: true,
            hasAdmin: true,
            lastResetAt: null,
            provisioning: attached ? ("recorded" as const) : ("pending_runtime" as const),
        };
    });
}

export async function resetAppAdmin(
    db: DatabaseExecutor,
    input: {
        workspaceId: bigint;
        userId: bigint;
        projectPublicId: string;
        newPassword: string;
        credentialSecret: string;
    },
) {
    return db.transaction(async (tx) => {
        const project = await getOwnedProject(tx, input.workspaceId, input.projectPublicId, true);
        const state = await readAdminState(tx, project.id);
        if (!state.hasAdmin) {
            throw new AppError({
                statusCode: 409,
                code: "PROJECT_WRITE_LOCKED",
                message: "Admin not initialized yet",
            });
        }
        const now = new Date();
        await tx.insert(auditEvents).values({
            publicId: nanoid(21),
            workspaceId: input.workspaceId,
            projectId: project.id,
            actorUserId: input.userId,
            action: "app_admin_reset",
            targetType: "project",
            targetRef: project.publicId,
            outcome: "succeeded",
            metadata: {
                passwordHash: hashAdminPassword(input.newPassword, input.credentialSecret),
                revokedSessionsAt: now.toISOString(),
            },
        });
        const attached = await runtimeAttached(tx, project.id);
        return {
            authEnabled: true,
            hasAdmin: true,
            lastResetAt: now.toISOString(),
            provisioning: attached ? ("recorded" as const) : ("pending_runtime" as const),
        };
    });
}
