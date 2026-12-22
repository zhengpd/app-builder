import { sql } from "drizzle-orm";
import {
    bigint,
    check,
    foreignKey,
    index,
    integer,
    jsonb,
    pgTable,
    text,
    timestamp,
    unique,
    uniqueIndex,
} from "drizzle-orm/pg-core";
import { users, workspaces } from "./identity.js";

export const projects = pgTable(
    "projects",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        workspaceId: bigint("workspace_id", { mode: "bigint" })
            .notNull()
            .references(() => workspaces.id),
        createdByUserId: bigint("created_by_user_id", { mode: "bigint" })
            .notNull()
            .references(() => users.id),
        name: text("name").notNull(),
        nameSource: text("name_source").notNull().default("auto"),
        status: text("status").notNull().default("active"),
        currentVersionId: bigint("current_version_id", { mode: "bigint" }),
        thumbnailAssetId: bigint("thumbnail_asset_id", { mode: "bigint" }),
        archivedAt: timestamp("archived_at", { withTimezone: true }),
        deletedAt: timestamp("deleted_at", { withTimezone: true }),
        purgeAfter: timestamp("purge_after", { withTimezone: true }),
        lastActivityAt: timestamp("last_activity_at", { withTimezone: true })
            .notNull()
            .defaultNow(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check(
            "chk_projects_active_deleted",
            sql`(${t.status} = 'active') = (${t.deletedAt} IS NULL AND ${t.purgeAfter} IS NULL)`,
        ),
        index("idx_projects_home_active")
            .on(t.workspaceId, t.lastActivityAt.desc(), t.id.desc())
            .where(sql`${t.status} = 'active' AND ${t.archivedAt} IS NULL`),
        index("idx_projects_archived_active")
            .on(t.workspaceId, t.archivedAt.desc(), t.id.desc())
            .where(sql`${t.status} = 'active' AND ${t.archivedAt} IS NOT NULL`),
        index("idx_projects_trashed_purge")
            .on(t.purgeAfter, t.id)
            .where(sql`${t.status} = 'trashed'`),
    ],
);

export const projectShares = pgTable(
    "project_shares",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        createdByUserId: bigint("created_by_user_id", { mode: "bigint" })
            .notNull()
            .references(() => users.id),
        tokenHash: text("token_hash").notNull().unique(),
        encryptedToken: text("encrypted_token").notNull(),
        keyVersion: text("key_version").notNull(),
        expiresAt: timestamp("expires_at", { withTimezone: true }),
        revokedAt: timestamp("revoked_at", { withTimezone: true }),
        revokedReason: text("revoked_reason"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        unique("uq_project_shares_project_id").on(t.projectId, t.id),
        uniqueIndex("uq_project_shares_unrevoked")
            .on(t.projectId)
            .where(sql`${t.revokedAt} IS NULL`),
    ],
);

export const projectOrigins = pgTable("project_origins", {
    projectId: bigint("project_id", { mode: "bigint" })
        .primaryKey()
        .references(() => projects.id, { onDelete: "cascade" }),
    originKind: text("origin_kind").notNull().default("remix"),
    sourceProjectId: bigint("source_project_id", { mode: "bigint" }).references(() => projects.id, {
        onDelete: "set null",
    }),
    sourceVersionId: bigint("source_version_id", { mode: "bigint" }),
    sourceShareId: bigint("source_share_id", { mode: "bigint" }).references(
        () => projectShares.id,
        { onDelete: "set null" },
    ),
    sourceVersionNumber: bigint("source_version_number", { mode: "bigint" }).notNull(),
    copiedAt: timestamp("copied_at", { withTimezone: true }).notNull(),
});

export const projectRemixGrants = pgTable(
    "project_remix_grants",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        shareId: bigint("share_id", { mode: "bigint" }).notNull(),
        versionId: bigint("version_id", { mode: "bigint" }).notNull(),
        grantedByUserId: bigint("granted_by_user_id", { mode: "bigint" })
            .notNull()
            .references(() => users.id),
        assetManifestDigest: text("asset_manifest_digest").notNull(),
        revokedAt: timestamp("revoked_at", { withTimezone: true }),
        revokedReason: text("revoked_reason"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        foreignKey({
            name: "fk_remix_grants_project_share",
            columns: [t.projectId, t.shareId],
            foreignColumns: [projectShares.projectId, projectShares.id],
        }).onDelete("cascade"),
        uniqueIndex("uq_remix_grants_active")
            .on(t.shareId, t.versionId)
            .where(sql`${t.revokedAt} IS NULL`),
    ],
);

export const assets = pgTable(
    "assets",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        workspaceId: bigint("workspace_id", { mode: "bigint" })
            .notNull()
            .references(() => workspaces.id),
        projectId: bigint("project_id", { mode: "bigint" }).references(() => projects.id, {
            onDelete: "cascade",
        }),
        uploadedByUserId: bigint("uploaded_by_user_id", { mode: "bigint" }).references(
            () => users.id,
        ),
        source: text("source").notNull(),
        mimeType: text("mime_type").notNull(),
        originalFilename: text("original_filename").notNull(),
        sizeBytes: bigint("size_bytes", { mode: "bigint" }).notNull(),
        sha256: text("sha256").notNull(),
        storageKey: text("storage_key").notNull().unique(),
        status: text("status").notNull().default("ready"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_assets_size_nonnegative", sql`${t.sizeBytes} >= 0`),
        unique("uq_assets_project_id").on(t.projectId, t.id),
        index("idx_assets_workspace_created").on(t.workspaceId, t.createdAt.desc()),
        index("idx_assets_project_status").on(t.projectId, t.status),
    ],
);

export const assetRedistributionGrants = pgTable(
    "asset_redistribution_grants",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        assetId: bigint("asset_id", { mode: "bigint" })
            .notNull()
            .references(() => assets.id, { onDelete: "cascade" }),
        grantedByUserId: bigint("granted_by_user_id", { mode: "bigint" })
            .notNull()
            .references(() => users.id),
        revokedAt: timestamp("revoked_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        uniqueIndex("uq_asset_redistribution_active")
            .on(t.projectId, t.assetId)
            .where(sql`${t.revokedAt} IS NULL`),
    ],
);

export const idempotencyKeys = pgTable(
    "idempotency_keys",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        actorScope: text("actor_scope").notNull(),
        operationType: text("operation_type").notNull(),
        idempotencyKey: text("idempotency_key").notNull(),
        requestDigest: text("request_digest").notNull(),
        status: text("status").notNull().default("in_progress"),
        responseStatusCode: integer("response_status_code"),
        responsePayload: jsonb("response_payload"),
        resourceType: text("resource_type"),
        resourceId: bigint("resource_id", { mode: "bigint" }),
        expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        unique("uq_idempotency_actor_op_key").on(t.actorScope, t.operationType, t.idempotencyKey),
        index("idx_idempotency_expires").on(t.expiresAt),
    ],
);
