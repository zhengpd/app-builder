import { sql } from "drizzle-orm";
import {
    bigint,
    check,
    index,
    pgTable,
    primaryKey,
    text,
    timestamp,
    uniqueIndex,
} from "drizzle-orm/pg-core";

export const users = pgTable("users", {
    id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
    publicId: text("public_id").notNull().unique(),
    kind: text("kind").notNull().default("anonymous"),
    status: text("status").notNull().default("active"),
    locale: text("locale").notNull().default("zh-CN"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const sessions = pgTable(
    "sessions",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        userId: bigint("user_id", { mode: "bigint" })
            .notNull()
            .references(() => users.id),
        tokenHash: text("token_hash").notNull().unique(),
        expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
        lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
        revokedAt: timestamp("revoked_at", { withTimezone: true }),
        revokedReason: text("revoked_reason"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        index("idx_sessions_user_active_expires")
            .on(t.userId, t.expiresAt.desc())
            .where(sql`${t.revokedAt} IS NULL`),
    ],
);

export const workspaces = pgTable(
    "workspaces",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        kind: text("kind").notNull().default("personal"),
        ownerUserId: bigint("owner_user_id", { mode: "bigint" })
            .notNull()
            .references(() => users.id),
        name: text("name").notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        uniqueIndex("uq_workspaces_personal_owner")
            .on(t.ownerUserId)
            .where(sql`${t.kind} = 'personal'`),
    ],
);

export const workspaceMembers = pgTable(
    "workspace_members",
    {
        workspaceId: bigint("workspace_id", { mode: "bigint" })
            .notNull()
            .references(() => workspaces.id),
        userId: bigint("user_id", { mode: "bigint" })
            .notNull()
            .references(() => users.id),
        role: text("role").notNull().default("owner"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        primaryKey({ columns: [t.workspaceId, t.userId] }),
        index("idx_workspace_members_user").on(t.userId),
    ],
);

export const workspaceRecoveryCodes = pgTable(
    "workspace_recovery_codes",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        workspaceId: bigint("workspace_id", { mode: "bigint" })
            .notNull()
            .references(() => workspaces.id),
        codeHash: text("code_hash").notNull().unique(),
        status: text("status").notNull().default("active"),
        issuedBySessionId: bigint("issued_by_session_id", { mode: "bigint" }).references(
            () => sessions.id,
            { onDelete: "set null" },
        ),
        consumedAt: timestamp("consumed_at", { withTimezone: true }),
        revokedAt: timestamp("revoked_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        uniqueIndex("uq_recovery_codes_active_ws")
            .on(t.workspaceId)
            .where(sql`${t.status} = 'active'`),
        check(
            "chk_recovery_codes_consumed_at",
            sql`(${t.status} = 'consumed') = (${t.consumedAt} IS NOT NULL)`,
        ),
        check(
            "chk_recovery_codes_revoked_at",
            sql`(${t.status} = 'revoked') = (${t.revokedAt} IS NOT NULL)`,
        ),
    ],
);

export const workspaceRecoveryAttempts = pgTable(
    "workspace_recovery_attempts",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        workspaceId: bigint("workspace_id", { mode: "bigint" })
            .notNull()
            .references(() => workspaces.id),
        oldRecoveryCodeId: bigint("old_recovery_code_id", { mode: "bigint" })
            .notNull()
            .references(() => workspaceRecoveryCodes.id),
        pendingNewCodeHash: text("pending_new_code_hash").notNull().unique(),
        deviceTokenHash: text("device_token_hash").notNull().unique(),
        confirmIdempotencyKey: text("confirm_idempotency_key"),
        status: text("status").notNull().default("pending"),
        expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
        confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
        resultSessionId: bigint("result_session_id", { mode: "bigint" }).references(
            () => sessions.id,
            { onDelete: "set null" },
        ),
        resultRecoveryCodeId: bigint("result_recovery_code_id", { mode: "bigint" }).references(
            () => workspaceRecoveryCodes.id,
            { onDelete: "set null" },
        ),
        encryptedResultSessionToken: text("encrypted_result_session_token"),
        keyVersion: text("key_version"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check(
            "chk_recovery_attempts_completed",
            sql`(${t.status} = 'completed') = (${t.confirmedAt} IS NOT NULL AND ${t.resultSessionId} IS NOT NULL AND ${t.resultRecoveryCodeId} IS NOT NULL)`,
        ),
        index("idx_recovery_attempts_pending_code")
            .on(t.oldRecoveryCodeId)
            .where(sql`${t.status} = 'pending'`),
        index("idx_recovery_attempts_encrypted_expires")
            .on(t.expiresAt)
            .where(sql`${t.encryptedResultSessionToken} IS NOT NULL`),
    ],
);
