import { and, eq, gt, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { SupportedLocale } from "@app-builder/contracts";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import {
    sessions,
    users,
    workspaceMembers,
    workspaceRecoveryCodes,
    workspaces,
} from "../../infrastructure/db/schema/index.js";
import { generateOpaqueToken, sha256Hex } from "../../infrastructure/crypto.js";

export interface AuthenticatedContext {
    sessionId: bigint;
    userId: bigint;
    userPublicId: string;
    userKind: "anonymous" | "registered";
    locale: SupportedLocale;
    workspaceId: bigint;
    workspacePublicId: string;
    workspaceName: string;
    hasRecoveryCode: boolean;
}

async function querySessionRow(db: AppDatabase, tokenHash: string, now: Date) {
    const rows = await db
        .select({
            sessionId: sessions.id,
            userId: users.id,
            userPublicId: users.publicId,
            userKind: users.kind,
            locale: users.locale,
            workspaceId: workspaces.id,
            workspacePublicId: workspaces.publicId,
            workspaceName: workspaces.name,
        })
        .from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId))
        .innerJoin(
            workspaces,
            and(eq(workspaces.ownerUserId, users.id), eq(workspaces.kind, "personal")),
        )
        .where(
            and(
                eq(sessions.tokenHash, tokenHash),
                isNull(sessions.revokedAt),
                gt(sessions.expiresAt, now),
                eq(users.status, "active"),
            ),
        )
        .limit(1);
    return rows[0] ?? null;
}

export async function resolveActiveSession(
    db: AppDatabase,
    rawToken: string | undefined,
    ttlDays: number,
): Promise<AuthenticatedContext | null> {
    if (!rawToken) {
        return null;
    }
    const now = new Date();
    const row = await querySessionRow(db, sha256Hex(rawToken), now);
    if (!row) {
        return null;
    }

    const nextExpiry = new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000);
    await db
        .update(sessions)
        .set({ lastSeenAt: now, expiresAt: nextExpiry, updatedAt: now })
        .where(eq(sessions.id, row.sessionId));

    const activeCodes = await db
        .select({ id: workspaceRecoveryCodes.id })
        .from(workspaceRecoveryCodes)
        .where(
            and(
                eq(workspaceRecoveryCodes.workspaceId, row.workspaceId),
                eq(workspaceRecoveryCodes.status, "active"),
            ),
        )
        .limit(1);

    return {
        ...row,
        userKind: row.userKind as "anonymous" | "registered",
        locale: row.locale as SupportedLocale,
        hasRecoveryCode: activeCodes.length > 0,
    };
}

async function createAnonymousWorkspace(
    db: AppDatabase,
    plainToken: string,
    ttlDays: number,
    initialLocale: SupportedLocale,
): Promise<AuthenticatedContext> {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000);

    return db.transaction(async (tx) => {
        const [user] = await tx
            .insert(users)
            .values({ publicId: nanoid(21), locale: initialLocale })
            .returning();
        const [ws] = await tx
            .insert(workspaces)
            .values({ publicId: nanoid(21), ownerUserId: user!.id, name: "Personal Workspace" })
            .returning();
        await tx
            .insert(workspaceMembers)
            .values({ workspaceId: ws!.id, userId: user!.id, role: "owner" });
        const [session] = await tx
            .insert(sessions)
            .values({
                publicId: nanoid(21),
                userId: user!.id,
                tokenHash: sha256Hex(plainToken),
                expiresAt,
                lastSeenAt: now,
            })
            .returning();

        return {
            sessionId: session!.id,
            userId: user!.id,
            userPublicId: user!.publicId,
            userKind: "anonymous",
            locale: initialLocale,
            workspaceId: ws!.id,
            workspacePublicId: ws!.publicId,
            workspaceName: ws!.name,
            hasRecoveryCode: false,
        };
    });
}

export async function bootstrapSession(
    db: AppDatabase,
    rawToken: string | undefined,
    ttlDays: number,
    initialLocale: SupportedLocale = "zh-CN",
): Promise<{ context: AuthenticatedContext; newSessionToken: string | null }> {
    const existing = await resolveActiveSession(db, rawToken, ttlDays);
    if (existing) {
        return { context: existing, newSessionToken: null };
    }
    const plainToken = generateOpaqueToken(32);
    const context = await createAnonymousWorkspace(db, plainToken, ttlDays, initialLocale);
    return { context, newSessionToken: plainToken };
}

export async function updateUserLocale(
    db: AppDatabase,
    userId: bigint,
    locale: SupportedLocale,
): Promise<SupportedLocale> {
    await db.update(users).set({ locale, updatedAt: new Date() }).where(eq(users.id, userId));
    return locale;
}
