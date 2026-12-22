import { sql } from "drizzle-orm";
import {
    type AnyPgColumn,
    bigint,
    boolean,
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
import { projectShares, projects } from "./projects.js";
import { projectOperations } from "./operations.js";
import { deliveryCandidates, projectBuilds, projectVersions } from "./delivery.js";

export const applicationEnvironments = pgTable(
    "application_environments",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        kind: text("kind").notNull(),
        status: text("status").notNull().default("provisioning"),
        activeVersionId: bigint("active_version_id", { mode: "bigint" }),
        activeDataGenerationId: bigint("active_data_generation_id", { mode: "bigint" }),
        activeSandboxId: bigint("active_sandbox_id", { mode: "bigint" }),
        runtimeGeneration: bigint("runtime_generation", { mode: "bigint" })
            .notNull()
            .default(sql`1`),
        uploadsStorageKey: text("uploads_storage_key"),
        switchingOperationId: bigint("switching_operation_id", { mode: "bigint" }).references(
            () => projectOperations.id,
            { onDelete: "set null" },
        ),
        lastActivityAt: timestamp("last_activity_at", { withTimezone: true })
            .notNull()
            .defaultNow(),
        expiresAt: timestamp("expires_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_app_env_runtime_gen_pos", sql`${t.runtimeGeneration} >= 1`),
        check(
            "chk_app_env_switching_op",
            sql`(${t.status} = 'switching') = (${t.switchingOperationId} IS NOT NULL)`,
        ),
        foreignKey({
            name: "fk_app_env_project_active_ver",
            columns: [t.projectId, t.activeVersionId],
            foreignColumns: [projectVersions.projectId, projectVersions.id],
        }),
        uniqueIndex("uq_app_env_owner_preview")
            .on(t.projectId)
            .where(sql`${t.kind} = 'owner_preview' AND ${t.status} <> 'deleted'`),
    ],
);

export const applicationDataGenerations = pgTable(
    "application_data_generations",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        environmentId: bigint("environment_id", { mode: "bigint" })
            .notNull()
            .references(() => applicationEnvironments.id, { onDelete: "cascade" }),
        generationNumber: bigint("generation_number", { mode: "bigint" }).notNull(),
        parentGenerationId: bigint("parent_generation_id", { mode: "bigint" }).references(
            (): AnyPgColumn => applicationDataGenerations.id,
        ),
        storageKey: text("storage_key").notNull().unique(),
        schemaVersion: text("schema_version").notNull(),
        migrationManifestDigest: text("migration_manifest_digest"),
        status: text("status").notNull().default("creating"),
        hasAcceptedWrites: boolean("has_accepted_writes").notNull().default(false),
        sizeBytes: bigint("size_bytes", { mode: "bigint" }),
        retiredAt: timestamp("retired_at", { withTimezone: true }),
        deletedAt: timestamp("deleted_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_data_gen_number_pos", sql`${t.generationNumber} >= 1`),
        unique("uq_data_gen_env_number").on(t.environmentId, t.generationNumber),
        unique("uq_data_gen_env_id").on(t.environmentId, t.id),
        index("idx_data_gen_retired_failed")
            .on(t.status, t.retiredAt)
            .where(sql`${t.status} IN ('retired', 'failed')`),
    ],
);

export const sandboxes = pgTable(
    "sandboxes",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" }).references(() => projects.id, {
            onDelete: "set null",
        }),
        operationId: bigint("operation_id", { mode: "bigint" }).references(
            () => projectOperations.id,
            { onDelete: "set null" },
        ),
        environmentId: bigint("environment_id", { mode: "bigint" }).references(
            () => applicationEnvironments.id,
            { onDelete: "set null" },
        ),
        purpose: text("purpose").notNull(),
        provider: text("provider").notNull(),
        externalInstanceId: text("external_instance_id"),
        imageDigest: text("image_digest").notNull(),
        resourceLimits: jsonb("resource_limits").notNull(),
        status: text("status").notNull().default("provisioning"),
        mountedDataGenerationId: bigint("mounted_data_generation_id", {
            mode: "bigint",
        }).references(() => applicationDataGenerations.id),
        mountMode: text("mount_mode").notNull().default("none"),
        runtimeGeneration: bigint("runtime_generation", { mode: "bigint" }),
        idleExpiresAt: timestamp("idle_expires_at", { withTimezone: true }),
        hardExpiresAt: timestamp("hard_expires_at", { withTimezone: true }),
        lastReconciledAt: timestamp("last_reconciled_at", { withTimezone: true }),
        terminatedAt: timestamp("terminated_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        uniqueIndex("uq_sandboxes_exclusive_data_writer")
            .on(t.mountedDataGenerationId)
            .where(
                sql`${t.mountedDataGenerationId} IS NOT NULL AND ${t.mountMode} = 'read_write' AND ${t.status} IN ('provisioning', 'ready', 'running', 'stopping')`,
            ),
        uniqueIndex("uq_sandboxes_provider_ext")
            .on(t.provider, t.externalInstanceId)
            .where(sql`${t.externalInstanceId} IS NOT NULL`),
    ],
);

export const applicationMigrations = pgTable(
    "application_migrations",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        operationId: bigint("operation_id", { mode: "bigint" })
            .notNull()
            .references(() => projectOperations.id, { onDelete: "cascade" }),
        environmentId: bigint("environment_id", { mode: "bigint" })
            .notNull()
            .references(() => applicationEnvironments.id, { onDelete: "cascade" }),
        sourceDataGenerationId: bigint("source_data_generation_id", { mode: "bigint" }).references(
            () => applicationDataGenerations.id,
        ),
        targetDataGenerationId: bigint("target_data_generation_id", { mode: "bigint" })
            .notNull()
            .references(() => applicationDataGenerations.id),
        expectedVersionId: bigint("expected_version_id", { mode: "bigint" }),
        fromSchemaVersion: text("from_schema_version"),
        toSchemaVersion: text("to_schema_version").notNull(),
        migrationDigest: text("migration_digest").notNull(),
        status: text("status").notNull().default("pending"),
        sandboxId: bigint("sandbox_id", { mode: "bigint" }).references(() => sandboxes.id, {
            onDelete: "set null",
        }),
        reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
        errorCode: text("error_code"),
        startedAt: timestamp("started_at", { withTimezone: true }),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        unique("uq_app_migrations_target_digest").on(t.targetDataGenerationId, t.migrationDigest),
    ],
);

export const projectPreviews = pgTable(
    "project_previews",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        environmentId: bigint("environment_id", { mode: "bigint" })
            .notNull()
            .references(() => applicationEnvironments.id, { onDelete: "cascade" }),
        buildId: bigint("build_id", { mode: "bigint" })
            .notNull()
            .references(() => projectBuilds.id),
        versionId: bigint("version_id", { mode: "bigint" }),
        candidateId: bigint("candidate_id", { mode: "bigint" }).references(
            () => deliveryCandidates.id,
            { onDelete: "set null" },
        ),
        sandboxId: bigint("sandbox_id", { mode: "bigint" }).references(() => sandboxes.id, {
            onDelete: "set null",
        }),
        kind: text("kind").notNull(),
        subdomainLabel: text("subdomain_label").notNull().unique(),
        runtimeGeneration: bigint("runtime_generation", { mode: "bigint" }).notNull(),
        status: text("status").notNull().default("starting"),
        internalPort: integer("internal_port"),
        accessExpiresAt: timestamp("access_expires_at", { withTimezone: true }),
        lastAccessedAt: timestamp("last_accessed_at", { withTimezone: true })
            .notNull()
            .defaultNow(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        index("idx_project_previews_env_status").on(t.environmentId, t.status),
        index("idx_project_previews_project_kind_status").on(t.projectId, t.kind, t.status),
    ],
);

export const demoSessions = pgTable(
    "demo_sessions",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        shareId: bigint("share_id", { mode: "bigint" }).notNull(),
        versionId: bigint("version_id", { mode: "bigint" }).notNull(),
        environmentId: bigint("environment_id", { mode: "bigint" })
            .notNull()
            .unique()
            .references(() => applicationEnvironments.id, { onDelete: "cascade" }),
        visitorTokenHash: text("visitor_token_hash").notNull().unique(),
        autoLoginSuppressed: boolean("auto_login_suppressed").notNull().default(false),
        status: text("status").notNull().default("active"),
        lastAccessedAt: timestamp("last_accessed_at", { withTimezone: true })
            .notNull()
            .defaultNow(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        foreignKey({
            name: "fk_demo_sessions_project_share",
            columns: [t.projectId, t.shareId],
            foreignColumns: [projectShares.projectId, projectShares.id],
        }).onDelete("cascade"),
        foreignKey({
            name: "fk_demo_sessions_project_ver",
            columns: [t.projectId, t.versionId],
            foreignColumns: [projectVersions.projectId, projectVersions.id],
        }).onDelete("cascade"),
        index("idx_demo_sessions_active_idle")
            .on(t.lastAccessedAt, t.id)
            .where(sql`${t.status} = 'active'`),
    ],
);

export const outboxEvents = pgTable(
    "outbox_events",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        eventId: text("event_id").notNull().unique(),
        aggregateType: text("aggregate_type").notNull(),
        aggregateId: bigint("aggregate_id", { mode: "bigint" }).notNull(),
        topic: text("topic").notNull(),
        eventType: text("event_type").notNull(),
        payload: jsonb("payload").notNull(),
        status: text("status").notNull().default("pending"),
        attemptCount: integer("attempt_count").notNull().default(0),
        maxAttempts: integer("max_attempts").notNull().default(20),
        nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
        leaseOwner: text("lease_owner"),
        leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
        publishedAt: timestamp("published_at", { withTimezone: true }),
        lastError: text("last_error"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        index("idx_outbox_events_poll")
            .on(t.nextAttemptAt, t.id)
            .where(sql`${t.status} IN ('pending', 'publishing')`),
    ],
);

export const eventArchives = pgTable(
    "event_archives",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        operationId: bigint("operation_id", { mode: "bigint" })
            .notNull()
            .references(() => projectOperations.id, { onDelete: "cascade" }),
        streamKind: text("stream_kind").notNull(),
        sequenceFrom: bigint("sequence_from", { mode: "bigint" }).notNull(),
        sequenceTo: bigint("sequence_to", { mode: "bigint" }).notNull(),
        recordCount: integer("record_count").notNull(),
        formatVersion: integer("format_version").notNull().default(1),
        storageKey: text("storage_key").notNull().unique(),
        sha256: text("sha256").notNull(),
        sizeBytes: bigint("size_bytes", { mode: "bigint" }).notNull(),
        status: text("status").notNull().default("writing"),
        verifiedAt: timestamp("verified_at", { withTimezone: true }),
        purgedAt: timestamp("purged_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_event_archives_seq_range", sql`${t.sequenceTo} >= ${t.sequenceFrom}`),
        check("chk_event_archives_record_count", sql`${t.recordCount} >= 0`),
    ],
);

export const auditEvents = pgTable(
    "audit_events",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        workspaceId: bigint("workspace_id", { mode: "bigint" }).references(() => workspaces.id, {
            onDelete: "set null",
        }),
        projectId: bigint("project_id", { mode: "bigint" }).references(() => projects.id, {
            onDelete: "set null",
        }),
        actorUserId: bigint("actor_user_id", { mode: "bigint" }).references(() => users.id, {
            onDelete: "set null",
        }),
        action: text("action").notNull(),
        targetType: text("target_type").notNull(),
        targetRef: text("target_ref"),
        outcome: text("outcome").notNull(),
        metadata: jsonb("metadata")
            .notNull()
            .default(sql`'{}'::jsonb`),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        index("idx_audit_events_ws_created").on(t.workspaceId, t.createdAt.desc()),
        index("idx_audit_events_project_created")
            .on(t.projectId, t.createdAt.desc())
            .where(sql`${t.projectId} IS NOT NULL`),
        index("idx_audit_events_action_created").on(t.action, t.createdAt.desc()),
    ],
);
