import { sql } from "drizzle-orm";
import {
    type AnyPgColumn,
    bigint,
    check,
    foreignKey,
    index,
    integer,
    jsonb,
    pgTable,
    primaryKey,
    text,
    timestamp,
    unique,
    uniqueIndex,
} from "drizzle-orm/pg-core";
import { users } from "./identity.js";
import { assets, projects } from "./projects.js";

export const conversations = pgTable(
    "conversations",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        createdByUserId: bigint("created_by_user_id", { mode: "bigint" })
            .notNull()
            .references(() => users.id),
        title: text("title").notNull(),
        status: text("status").notNull().default("active"),
        nextMessageSequence: bigint("next_message_sequence", { mode: "bigint" })
            .notNull()
            .default(sql`1`),
        lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_conversations_next_seq", sql`${t.nextMessageSequence} >= 1`),
        unique("uq_conversations_project_id").on(t.projectId, t.id),
        index("idx_conversations_project_activity").on(
            t.projectId,
            sql`${t.lastMessageAt} DESC NULLS LAST`,
            t.id.desc(),
        ),
    ],
);

export const messages = pgTable(
    "messages",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        conversationId: bigint("conversation_id", { mode: "bigint" }).notNull(),
        sequence: bigint("sequence", { mode: "bigint" }).notNull(),
        role: text("role").notNull(),
        type: text("type").notNull(),
        status: text("status").notNull().default("completed"),
        content: text("content").notNull(),
        metadata: jsonb("metadata")
            .notNull()
            .default(sql`'{}'::jsonb`),
        clientMessageId: text("client_message_id"),
        operationId: bigint("operation_id", { mode: "bigint" }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_messages_sequence_pos", sql`${t.sequence} >= 1`),
        foreignKey({
            name: "fk_messages_project_conversation",
            columns: [t.projectId, t.conversationId],
            foreignColumns: [conversations.projectId, conversations.id],
        }).onDelete("cascade"),
        unique("uq_messages_conversation_seq").on(t.conversationId, t.sequence),
        unique("uq_messages_project_conv_id").on(t.projectId, t.conversationId, t.id),
        uniqueIndex("uq_messages_client_id")
            .on(t.conversationId, t.clientMessageId)
            .where(sql`${t.clientMessageId} IS NOT NULL`),
    ],
);

export const messageAssets = pgTable(
    "message_assets",
    {
        messageId: bigint("message_id", { mode: "bigint" })
            .notNull()
            .references(() => messages.id, { onDelete: "cascade" }),
        assetId: bigint("asset_id", { mode: "bigint" })
            .notNull()
            .references(() => assets.id, { onDelete: "restrict" }),
        usageKind: text("usage_kind").notNull(),
        sortOrder: integer("sort_order").notNull(),
        selectionMeta: jsonb("selection_meta"),
    },
    (t) => [
        check("chk_message_assets_sort_order", sql`${t.sortOrder} >= 0`),
        primaryKey({ columns: [t.messageId, t.sortOrder] }),
        index("idx_message_assets_asset").on(t.assetId),
    ],
);

export const projectRequirements = pgTable(
    "project_requirements",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        logicalKey: text("logical_key").notNull(),
        revision: integer("revision").notNull(),
        title: text("title").notNull(),
        description: text("description").notNull(),
        sourceType: text("source_type").notNull(),
        sourceRefId: bigint("source_ref_id", { mode: "bigint" }),
        status: text("status").notNull().default("active"),
        supersededById: bigint("superseded_by_id", { mode: "bigint" }).references(
            (): AnyPgColumn => projectRequirements.id,
        ),
        changeReason: text("change_reason"),
        introducedInOperationId: bigint("introduced_in_operation_id", { mode: "bigint" }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_project_requirements_revision", sql`${t.revision} >= 1`),
        unique("uq_project_requirements_key_rev").on(t.projectId, t.logicalKey, t.revision),
        unique("uq_project_requirements_project_id").on(t.projectId, t.id),
        index("idx_project_requirements_status").on(t.projectId, t.status),
    ],
);

export const acceptanceCriteria = pgTable(
    "acceptance_criteria",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        requirementId: bigint("requirement_id", { mode: "bigint" }),
        logicalKey: text("logical_key").notNull(),
        revision: integer("revision").notNull(),
        category: text("category").notNull(),
        severity: text("severity").notNull().default("blocking"),
        description: text("description").notNull(),
        assertionSpec: jsonb("assertion_spec").notNull(),
        status: text("status").notNull().default("active"),
        supersededById: bigint("superseded_by_id", { mode: "bigint" }).references(
            (): AnyPgColumn => acceptanceCriteria.id,
        ),
        changeReason: text("change_reason"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_acceptance_criteria_revision", sql`${t.revision} >= 1`),
        foreignKey({
            name: "fk_acceptance_criteria_project_req",
            columns: [t.projectId, t.requirementId],
            foreignColumns: [projectRequirements.projectId, projectRequirements.id],
        }),
        unique("uq_acceptance_criteria_key_rev").on(t.projectId, t.logicalKey, t.revision),
        unique("uq_acceptance_criteria_project_id").on(t.projectId, t.id),
        index("idx_acceptance_criteria_status").on(t.projectId, t.status),
    ],
);

export const acceptanceSets = pgTable(
    "acceptance_sets",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        digest: text("digest").notNull(),
        createdByOperationId: bigint("created_by_operation_id", { mode: "bigint" }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        unique("uq_acceptance_sets_project_id").on(t.projectId, t.id),
        unique("uq_acceptance_sets_project_digest").on(t.projectId, t.digest),
    ],
);

export const acceptanceSetItems = pgTable(
    "acceptance_set_items",
    {
        acceptanceSetId: bigint("acceptance_set_id", { mode: "bigint" })
            .notNull()
            .references(() => acceptanceSets.id, { onDelete: "cascade" }),
        criterionId: bigint("criterion_id", { mode: "bigint" })
            .notNull()
            .references(() => acceptanceCriteria.id),
    },
    (t) => [primaryKey({ columns: [t.acceptanceSetId, t.criterionId] })],
);
