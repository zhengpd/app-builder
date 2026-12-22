import { and, eq } from "drizzle-orm";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import { idempotencyKeys } from "../../infrastructure/db/schema/index.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import { AppError } from "../errors.js";

export interface IdempotencyOutcome<T> {
    replayed: boolean;
    statusCode: number;
    payload: T;
}

export interface IdempotencyInput {
    actorScope: string;
    operationType: string;
    idempotencyKey: string;
    requestDigest: string;
    ttlMs?: number;
}

async function resolveExistingIdempotency<T>(
    tx: DatabaseTransaction,
    input: IdempotencyInput,
): Promise<IdempotencyOutcome<T>> {
    const [existing] = await tx
        .select()
        .from(idempotencyKeys)
        .where(
            and(
                eq(idempotencyKeys.actorScope, input.actorScope),
                eq(idempotencyKeys.operationType, input.operationType),
                eq(idempotencyKeys.idempotencyKey, input.idempotencyKey),
            ),
        )
        .for("update");

    if (!existing) {
        throw new AppError({
            statusCode: 409,
            code: "IDEMPOTENCY_CONFLICT",
            message: "Concurrent idempotency conflict",
            retryable: true,
        });
    }
    if (existing.requestDigest !== input.requestDigest) {
        throw new AppError({
            statusCode: 409,
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key reused with different request payload",
        });
    }
    if (existing.status === "completed" && existing.responseStatusCode !== null) {
        return {
            replayed: true,
            statusCode: existing.responseStatusCode,
            payload: existing.responsePayload as T,
        };
    }
    throw new AppError({
        statusCode: 409,
        code: "IDEMPOTENCY_CONFLICT",
        message: "Request with this Idempotency-Key is already in progress",
        retryable: true,
        retryAfterMs: 1000,
    });
}

export async function runWithIdempotency<T>(
    db: AppDatabase,
    input: IdempotencyInput,
    handler: (
        tx: DatabaseTransaction,
    ) => Promise<{ statusCode: number; payload: T; resourceType?: string; resourceId?: bigint }>,
): Promise<IdempotencyOutcome<T>> {
    const expiresAt = new Date(Date.now() + (input.ttlMs ?? 24 * 60 * 60 * 1000));

    return db.transaction(async (tx) => {
        const inserted = await tx
            .insert(idempotencyKeys)
            .values({
                actorScope: input.actorScope,
                operationType: input.operationType,
                idempotencyKey: input.idempotencyKey,
                requestDigest: input.requestDigest,
                status: "in_progress",
                expiresAt,
            })
            .onConflictDoNothing()
            .returning();

        if (inserted.length === 0) {
            return resolveExistingIdempotency<T>(tx, input);
        }

        const result = await handler(tx);
        await tx
            .update(idempotencyKeys)
            .set({
                status: "completed",
                responseStatusCode: result.statusCode,
                responsePayload: result.payload as Record<string, unknown>,
                resourceType: result.resourceType ?? null,
                resourceId: result.resourceId ?? null,
                updatedAt: new Date(),
            })
            .where(eq(idempotencyKeys.id, inserted[0]!.id));

        return { replayed: false, statusCode: result.statusCode, payload: result.payload };
    });
}
