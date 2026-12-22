import { createHmac } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { DatabaseExecutor } from "../../infrastructure/db/tx.js";
import {
    applicationEnvironments,
    auditEvents,
    projectVersions,
    projects,
    sandboxes,
} from "../../infrastructure/db/schema/index.js";
import type { SandboxProvider } from "../../infrastructure/sandbox/sandbox-provider.js";
import { sha256Hex } from "../../infrastructure/crypto.js";
import { AppError } from "../errors.js";

/**
 * App admin lifecycle. The generated application owns its `users` table inside
 * its private SQLite; the platform records admin intent (initialize / reset)
 * and forwards the credential hash to the runtime at sandbox handover. Until a
 * live sandbox is attached the result is marked `pending_runtime`.
 */

export interface AppAdminRuntimeDelivery {
    sandboxProvider?: SandboxProvider;
    bootstrapSecret?: string;
    fetchImpl?: typeof fetch;
}

type RuntimeDeliveryOutcome =
    | { applied: true; endpoint: string; statusCode: number }
    | { applied: false; reason: string };

interface AdminState {
    authEnabled: boolean;
    hasAdmin: boolean;
    lastResetAt: string | null;
    adminEmail: string | null;
}

export function computeBootstrapSignature(email: string, secret: string): string {
    return createHmac("sha256", secret).update(email).digest("hex");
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

async function findActiveOwnerSandboxRef(
    db: DatabaseExecutor,
    projectId: bigint,
): Promise<string | null> {
    const [envRow] = await db
        .select({ activeSandboxId: applicationEnvironments.activeSandboxId })
        .from(applicationEnvironments)
        .where(
            and(
                eq(applicationEnvironments.projectId, projectId),
                eq(applicationEnvironments.kind, "owner_preview"),
            ),
        )
        .limit(1);
    if (!envRow?.activeSandboxId) {
        return null;
    }
    const [sandbox] = await db
        .select({ externalInstanceId: sandboxes.externalInstanceId })
        .from(sandboxes)
        .where(eq(sandboxes.id, envRow.activeSandboxId))
        .limit(1);
    return sandbox?.externalInstanceId ?? null;
}

async function deliverAdminToRuntime(params: {
    sandboxRef: string | null;
    path: "/__ab/internal/bootstrap-admin" | "/__ab/internal/reset-admin";
    email: string | null;
    password: string;
    credentialSecret: string;
    runtimeDelivery?: AppAdminRuntimeDelivery;
}): Promise<RuntimeDeliveryOutcome | null> {
    const provider = params.runtimeDelivery?.sandboxProvider;
    const getEndpointUrl = provider?.getEndpointUrl;
    if (!params.sandboxRef || !getEndpointUrl || !params.email) {
        return null;
    }
    const secret = params.runtimeDelivery?.bootstrapSecret ?? params.credentialSecret;
    const fetchFn = params.runtimeDelivery?.fetchImpl ?? fetch;
    try {
        const endpoint = (await getEndpointUrl.call(provider, params.sandboxRef, 3000)).replace(
            /\/+$/,
            "",
        );
        const signature = computeBootstrapSignature(params.email, secret);
        const response = await fetchFn(`${endpoint}${params.path}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-ab-bootstrap-signature": signature,
            },
            body: JSON.stringify({ email: params.email, password: params.password }),
        });
        if (response.ok) {
            return { applied: true, endpoint, statusCode: response.status };
        }
        const detail = await response.text().catch(() => "");
        return {
            applied: false,
            reason: `runtime_http_${response.status}${detail ? `:${detail.slice(0, 200)}` : ""}`,
        };
    } catch (error) {
        return {
            applied: false,
            reason: error instanceof Error ? error.message : String(error),
        };
    }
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

export interface BootstrapAppAdminInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    email: string;
    password: string;
    credentialSecret: string;
    runtimeDelivery?: AppAdminRuntimeDelivery;
}

export interface ResetAppAdminInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    newPassword: string;
    credentialSecret: string;
    runtimeDelivery?: AppAdminRuntimeDelivery;
}

async function recordAdminAudit(
    tx: DatabaseExecutor,
    params: {
        workspaceId: bigint;
        projectId: bigint;
        projectPublicId: string;
        userId: bigint;
        action: "app_admin_bootstrapped" | "app_admin_reset";
        metadata: Record<string, unknown>;
    },
): Promise<void> {
    await tx.insert(auditEvents).values({
        publicId: nanoid(21),
        workspaceId: params.workspaceId,
        projectId: params.projectId,
        actorUserId: params.userId,
        action: params.action,
        targetType: "project",
        targetRef: params.projectPublicId,
        outcome: "succeeded",
        metadata: params.metadata,
    });
}

export async function bootstrapAppAdmin(db: DatabaseExecutor, input: BootstrapAppAdminInput) {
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
        const sandboxRef = await findActiveOwnerSandboxRef(tx, project.id);
        const delivery = await deliverAdminToRuntime({
            sandboxRef,
            path: "/__ab/internal/bootstrap-admin",
            email: input.email,
            password: input.password,
            credentialSecret: input.credentialSecret,
            runtimeDelivery: input.runtimeDelivery,
        });
        await recordAdminAudit(tx, {
            workspaceId: input.workspaceId,
            projectId: project.id,
            projectPublicId: project.publicId,
            userId: input.userId,
            action: "app_admin_bootstrapped",
            metadata: {
                email: input.email,
                passwordHash: hashAdminPassword(input.password, input.credentialSecret),
                ...(delivery && !delivery.applied ? { runtimeDeliveryError: delivery.reason } : {}),
            },
        });
        return {
            authEnabled: true,
            hasAdmin: true,
            lastResetAt: null,
            provisioning: delivery?.applied ? ("applied" as const) : ("pending_runtime" as const),
        };
    });
}

export async function resetAppAdmin(db: DatabaseExecutor, input: ResetAppAdminInput) {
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
        const sandboxRef = await findActiveOwnerSandboxRef(tx, project.id);
        const delivery = await deliverAdminToRuntime({
            sandboxRef,
            path: "/__ab/internal/reset-admin",
            email: state.adminEmail,
            password: input.newPassword,
            credentialSecret: input.credentialSecret,
            runtimeDelivery: input.runtimeDelivery,
        });
        await recordAdminAudit(tx, {
            workspaceId: input.workspaceId,
            projectId: project.id,
            projectPublicId: project.publicId,
            userId: input.userId,
            action: "app_admin_reset",
            metadata: {
                passwordHash: hashAdminPassword(input.newPassword, input.credentialSecret),
                revokedSessionsAt: now.toISOString(),
                ...(delivery && !delivery.applied ? { runtimeDeliveryError: delivery.reason } : {}),
            },
        });
        return {
            authEnabled: true,
            hasAdmin: true,
            lastResetAt: now.toISOString(),
            provisioning: delivery?.applied ? ("applied" as const) : ("pending_runtime" as const),
        };
    });
}
