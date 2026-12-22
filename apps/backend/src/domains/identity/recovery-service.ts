import { and, eq, isNull, ne } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { SupportedLocale } from "@app-builder/contracts";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    auditEvents,
    sessions,
    users,
    workspaceRecoveryAttempts,
    workspaceRecoveryCodes,
    workspaces,
} from "../../infrastructure/db/schema/index.js";
import {
    decryptAead,
    deriveHkdfKey,
    encryptAead,
    generateOpaqueToken,
    generateRecoveryCode,
    sha256Hex,
} from "../../infrastructure/crypto.js";
import { AppError } from "../errors.js";
import { runWithIdempotency } from "../idempotency/idempotency-service.js";

const RECOVERY_ATTEMPT_TTL_MS = 15 * 60 * 1000;

export interface ConfirmRecoveryResult {
    sessionToken: string;
    workspaceId: string;
    locale: SupportedLocale;
    confirmedAt: string;
    replayed: boolean;
}

export interface ConfirmRecoveryInput {
    attemptId: string;
    deviceToken: string;
    idempotencyKey: string;
    recoveryKdfSecret: string;
    sessionTtlDays: number;
}

export async function issueRecoveryCode(
    db: AppDatabase,
    workspaceId: bigint,
    sessionId: bigint,
): Promise<{ recoveryCode: string; issuedAt: string }> {
    const plainCode = generateRecoveryCode();
    const now = new Date();
    await db.transaction(async (tx) => {
        await tx
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.id, workspaceId))
            .for("update");
        await tx
            .update(workspaceRecoveryCodes)
            .set({ status: "revoked", revokedAt: now, updatedAt: now })
            .where(
                and(
                    eq(workspaceRecoveryCodes.workspaceId, workspaceId),
                    eq(workspaceRecoveryCodes.status, "active"),
                ),
            );
        await tx.insert(workspaceRecoveryCodes).values({
            workspaceId,
            codeHash: sha256Hex(plainCode),
            status: "active",
            issuedBySessionId: sessionId,
        });
    });
    return { recoveryCode: plainCode, issuedAt: now.toISOString() };
}

async function createRecoveryAttempt(
    db: DatabaseTransaction,
    rawRecoveryCode: string,
): Promise<{ attemptId: string; pendingNewCode: string; deviceToken: string; expiresAt: string }> {
    const [activeCode] = await db
        .select()
        .from(workspaceRecoveryCodes)
        .where(
            and(
                eq(workspaceRecoveryCodes.codeHash, sha256Hex(rawRecoveryCode.trim())),
                eq(workspaceRecoveryCodes.status, "active"),
            ),
        )
        .limit(1);
    if (!activeCode) {
        throw new AppError({
            statusCode: 401,
            code: "UNAUTHORIZED",
            message: "Invalid or already used recovery code",
        });
    }

    const pendingNewCode = generateRecoveryCode();
    const deviceToken = generateOpaqueToken(32);
    const expiresAt = new Date(Date.now() + RECOVERY_ATTEMPT_TTL_MS);
    const [attempt] = await db
        .insert(workspaceRecoveryAttempts)
        .values({
            publicId: nanoid(21),
            workspaceId: activeCode.workspaceId,
            oldRecoveryCodeId: activeCode.id,
            pendingNewCodeHash: sha256Hex(pendingNewCode),
            deviceTokenHash: sha256Hex(deviceToken),
            status: "pending",
            expiresAt,
        })
        .returning();

    return {
        attemptId: attempt!.publicId,
        pendingNewCode,
        deviceToken,
        expiresAt: expiresAt.toISOString(),
    };
}

export async function initiateRecovery(
    db: AppDatabase,
    input: { recoveryCode: string; idempotencyKey: string; recoveryKdfSecret: string },
): Promise<Awaited<ReturnType<typeof createRecoveryAttempt>>> {
    const code = input.recoveryCode.trim();
    const key = deriveHkdfKey(code, input.recoveryKdfSecret, "ab-recovery-initiate-v1");
    const { payload, replayed } = await runWithIdempotency(
        db,
        {
            actorScope: "public:workspace-recovery",
            operationType: "recovery_initiate",
            idempotencyKey: input.idempotencyKey,
            requestDigest: sha256Hex(code),
            ttlMs: RECOVERY_ATTEMPT_TTL_MS,
        },
        async (tx) => {
            const result = await createRecoveryAttempt(tx, code);
            return {
                statusCode: 200,
                payload: {
                    attemptId: result.attemptId,
                    protectedResult: encryptAead(JSON.stringify(result), key),
                },
            };
        },
    );
    if (replayed) {
        await assertPendingRecoveryReplay(db, payload.attemptId);
    }
    return JSON.parse(decryptAead(payload.protectedResult, key));
}

async function assertPendingRecoveryReplay(db: AppDatabase, attemptId: string): Promise<void> {
    const [attempt] = await db
        .select({ expiresAt: workspaceRecoveryAttempts.expiresAt })
        .from(workspaceRecoveryAttempts)
        .innerJoin(
            workspaceRecoveryCodes,
            eq(workspaceRecoveryCodes.id, workspaceRecoveryAttempts.oldRecoveryCodeId),
        )
        .where(
            and(
                eq(workspaceRecoveryAttempts.publicId, attemptId),
                eq(workspaceRecoveryAttempts.status, "pending"),
                eq(workspaceRecoveryCodes.status, "active"),
            ),
        );
    if (!attempt || attempt.expiresAt.getTime() <= Date.now()) {
        throw new AppError({
            statusCode: 401,
            code: "UNAUTHORIZED",
            message: "Recovery attempt expired or no longer pending",
        });
    }
}

async function replayCompletedRecovery(
    tx: DatabaseTransaction,
    attempt: typeof workspaceRecoveryAttempts.$inferSelect,
    workspace: typeof workspaces.$inferSelect,
    ownerLocale: SupportedLocale,
    input: ConfirmRecoveryInput,
): Promise<ConfirmRecoveryResult> {
    if (
        attempt.confirmIdempotencyKey !== input.idempotencyKey ||
        !attempt.encryptedResultSessionToken ||
        !attempt.resultSessionId ||
        attempt.expiresAt.getTime() <= Date.now()
    ) {
        throw new AppError({
            statusCode: 401,
            code: "UNAUTHORIZED",
            message: "Recovery attempt expired or mismatched",
        });
    }
    const [resultSession] = await tx
        .select()
        .from(sessions)
        .where(eq(sessions.id, attempt.resultSessionId))
        .limit(1);
    if (!resultSession || resultSession.revokedAt !== null) {
        throw new AppError({
            statusCode: 401,
            code: "UNAUTHORIZED",
            message: "Recovered session has already been revoked",
        });
    }
    const key = deriveHkdfKey(input.deviceToken, input.recoveryKdfSecret, "ab-recovery-result-v1");
    return {
        sessionToken: decryptAead(attempt.encryptedResultSessionToken, key),
        workspaceId: workspace.publicId,
        locale: ownerLocale,
        confirmedAt: (attempt.confirmedAt ?? new Date()).toISOString(),
        replayed: true,
    };
}

async function issueReplacementSessionAndCode(
    tx: DatabaseTransaction,
    ws: typeof workspaces.$inferSelect,
    pendingNewCodeHash: string,
    sessionTtlDays: number,
    now: Date,
) {
    const plainSessionToken = generateOpaqueToken(32);
    const sessionExpiry = new Date(now.getTime() + sessionTtlDays * 24 * 60 * 60 * 1000);
    const [newSession] = await tx
        .insert(sessions)
        .values({
            publicId: nanoid(21),
            userId: ws.ownerUserId,
            tokenHash: sha256Hex(plainSessionToken),
            expiresAt: sessionExpiry,
            lastSeenAt: now,
        })
        .returning();
    const [newCode] = await tx
        .insert(workspaceRecoveryCodes)
        .values({
            workspaceId: ws.id,
            codeHash: pendingNewCodeHash,
            status: "active",
            issuedBySessionId: newSession!.id,
        })
        .returning();
    return { plainSessionToken, newSessionId: newSession!.id, newCodeId: newCode!.id };
}

async function rotateCredentialsForRecovery(
    tx: DatabaseTransaction,
    ws: typeof workspaces.$inferSelect,
    attempt: typeof workspaceRecoveryAttempts.$inferSelect,
    oldCodeId: bigint,
    input: ConfirmRecoveryInput,
    now: Date,
): Promise<string> {
    await tx
        .update(workspaceRecoveryCodes)
        .set({ status: "consumed", consumedAt: now, updatedAt: now })
        .where(eq(workspaceRecoveryCodes.id, oldCodeId));
    await tx
        .update(sessions)
        .set({ revokedAt: now, revokedReason: "workspace_recovered", updatedAt: now })
        .where(and(eq(sessions.userId, ws.ownerUserId), isNull(sessions.revokedAt)));

    const issued = await issueReplacementSessionAndCode(
        tx,
        ws,
        attempt.pendingNewCodeHash,
        input.sessionTtlDays,
        now,
    );
    const kdfKey = deriveHkdfKey(
        input.deviceToken,
        input.recoveryKdfSecret,
        "ab-recovery-result-v1",
    );
    await tx
        .update(workspaceRecoveryAttempts)
        .set({
            status: "completed",
            confirmedAt: now,
            confirmIdempotencyKey: input.idempotencyKey,
            resultSessionId: issued.newSessionId,
            resultRecoveryCodeId: issued.newCodeId,
            encryptedResultSessionToken: encryptAead(issued.plainSessionToken, kdfKey),
            keyVersion: "v1",
            updatedAt: now,
        })
        .where(eq(workspaceRecoveryAttempts.id, attempt.id));
    return issued.plainSessionToken;
}

async function finalizeRecoveryAudit(
    tx: DatabaseTransaction,
    ws: typeof workspaces.$inferSelect,
    oldCodeId: bigint,
    attemptId: bigint,
    now: Date,
): Promise<void> {
    await tx
        .update(workspaceRecoveryAttempts)
        .set({ status: "superseded", updatedAt: now })
        .where(
            and(
                eq(workspaceRecoveryAttempts.oldRecoveryCodeId, oldCodeId),
                eq(workspaceRecoveryAttempts.status, "pending"),
                ne(workspaceRecoveryAttempts.id, attemptId),
            ),
        );
    await tx.insert(auditEvents).values({
        publicId: nanoid(21),
        workspaceId: ws.id,
        actorUserId: ws.ownerUserId,
        action: "workspace_recovered",
        targetType: "workspace",
        targetRef: ws.publicId,
        outcome: "succeeded",
        metadata: {},
    });
}

async function lockRecoveryAttempt(
    tx: DatabaseTransaction,
    attemptId: string,
    deviceToken: string,
) {
    const [initial] = await tx
        .select({
            id: workspaceRecoveryAttempts.id,
            workspaceId: workspaceRecoveryAttempts.workspaceId,
        })
        .from(workspaceRecoveryAttempts)
        .where(eq(workspaceRecoveryAttempts.publicId, attemptId))
        .limit(1);
    if (!initial) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Recovery attempt not found",
        });
    }
    const [ws] = await tx
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, initial.workspaceId))
        .for("update");
    const [attempt] = await tx
        .select()
        .from(workspaceRecoveryAttempts)
        .where(eq(workspaceRecoveryAttempts.id, initial.id))
        .for("update");
    if (!ws || !attempt || attempt.deviceTokenHash !== sha256Hex(deviceToken)) {
        throw new AppError({
            statusCode: 401,
            code: "UNAUTHORIZED",
            message: "Invalid device token",
        });
    }
    const [owner] = await tx.select().from(users).where(eq(users.id, ws.ownerUserId)).limit(1);
    return { ws, attempt, ownerLocale: (owner?.locale ?? "zh-CN") as SupportedLocale };
}

async function executeConfirmTx(
    tx: DatabaseTransaction,
    input: ConfirmRecoveryInput,
    now: Date,
): Promise<ConfirmRecoveryResult> {
    const { ws, attempt, ownerLocale } = await lockRecoveryAttempt(
        tx,
        input.attemptId,
        input.deviceToken,
    );
    if (attempt.status === "completed") {
        return replayCompletedRecovery(tx, attempt, ws, ownerLocale, input);
    }
    if (attempt.status !== "pending" || attempt.expiresAt.getTime() <= now.getTime()) {
        throw new AppError({
            statusCode: 401,
            code: "UNAUTHORIZED",
            message: "Recovery attempt is no longer valid",
        });
    }
    const [oldCode] = await tx
        .select()
        .from(workspaceRecoveryCodes)
        .where(eq(workspaceRecoveryCodes.id, attempt.oldRecoveryCodeId))
        .for("update");
    if (!oldCode || oldCode.status !== "active") {
        throw new AppError({
            statusCode: 401,
            code: "UNAUTHORIZED",
            message: "Recovery code was already consumed",
        });
    }

    const sessionToken = await rotateCredentialsForRecovery(
        tx,
        ws,
        attempt,
        oldCode.id,
        input,
        now,
    );
    await finalizeRecoveryAudit(tx, ws, oldCode.id, attempt.id, now);
    return {
        sessionToken,
        workspaceId: ws.publicId,
        locale: ownerLocale,
        confirmedAt: now.toISOString(),
        replayed: false,
    };
}

export async function confirmRecovery(
    db: AppDatabase,
    input: ConfirmRecoveryInput,
): Promise<ConfirmRecoveryResult> {
    const now = new Date();
    return db.transaction((tx) => executeConfirmTx(tx, input, now));
}

export async function abortRecovery(
    db: AppDatabase,
    attemptId: string,
    deviceToken: string,
): Promise<void> {
    await db
        .update(workspaceRecoveryAttempts)
        .set({ status: "aborted", updatedAt: new Date() })
        .where(
            and(
                eq(workspaceRecoveryAttempts.publicId, attemptId),
                eq(workspaceRecoveryAttempts.deviceTokenHash, sha256Hex(deviceToken)),
                eq(workspaceRecoveryAttempts.status, "pending"),
            ),
        );
}
