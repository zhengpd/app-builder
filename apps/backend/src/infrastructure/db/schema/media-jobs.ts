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
import { assets, projects } from "./projects.js";
import { conversations, messages } from "./conversations.js";

export const mediaGenerationJobs = pgTable(
    "media_generation_jobs",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        workspaceId: bigint("workspace_id", { mode: "bigint" })
            .notNull()
            .references(() => workspaces.id),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        conversationId: bigint("conversation_id", { mode: "bigint" }).notNull(),
        createdByUserId: bigint("created_by_user_id", { mode: "bigint" })
            .notNull()
            .references(() => users.id),
        messageId: bigint("message_id", { mode: "bigint" }).notNull(),
        logicalKey: text("logical_key").notNull(),
        revision: integer("revision").notNull(),
        parentJobId: bigint("parent_job_id", { mode: "bigint" }).references(
            (): AnyPgColumn => mediaGenerationJobs.id,
            { onDelete: "set null" },
        ),
        mediaKind: text("media_kind").notNull().default("video"),
        prompt: text("prompt").notNull(),
        firstFrameAssetId: bigint("first_frame_asset_id", { mode: "bigint" }).references(
            () => assets.id,
            { onDelete: "set null" },
        ),
        durationSec: integer("duration_sec").notNull(),
        resolution: text("resolution").notNull(),
        aspectRatio: text("aspect_ratio").notNull(),
        outputFormat: text("output_format").notNull().default("mp4"),
        generateAudio: boolean("generate_audio").notNull().default(false),
        requestOptionsJson: jsonb("request_options_json")
            .notNull()
            .default(sql`'{}'::jsonb`),
        idempotencyKey: text("idempotency_key").notNull(),
        status: text("status").notNull().default("queued"),
        provider: text("provider").notNull(),
        modelName: text("model_name").notNull(),
        providerTaskId: text("provider_task_id"),
        pollAttempts: integer("poll_attempts").notNull().default(0),
        nextPollAt: timestamp("next_poll_at", { withTimezone: true }),
        errorCode: text("error_code"),
        errorMessage: text("error_message"),
        resultAssetId: bigint("result_asset_id", { mode: "bigint" }).references(() => assets.id, {
            onDelete: "set null",
        }),
        posterAssetId: bigint("poster_asset_id", { mode: "bigint" }).references(() => assets.id, {
            onDelete: "set null",
        }),
        metadataJson: jsonb("metadata_json")
            .notNull()
            .default(sql`'{}'::jsonb`),
        submittedAt: timestamp("submitted_at", { withTimezone: true }),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_media_jobs_revision_pos", sql`${t.revision} >= 1`),
        check("chk_media_jobs_duration_pos", sql`${t.durationSec} > 0`),
        check("chk_media_jobs_poll_attempts_nonneg", sql`${t.pollAttempts} >= 0`),
        check(
            "chk_media_jobs_terminal_finished",
            sql`(${t.finishedAt} IS NOT NULL) = (${t.status} IN ('ready', 'failed', 'cancelled'))`,
        ),
        foreignKey({
            name: "fk_media_jobs_project_conversation",
            columns: [t.projectId, t.conversationId],
            foreignColumns: [conversations.projectId, conversations.id],
        }).onDelete("cascade"),
        foreignKey({
            name: "fk_media_jobs_project_conv_message",
            columns: [t.projectId, t.conversationId, t.messageId],
            foreignColumns: [messages.projectId, messages.conversationId, messages.id],
        }).onDelete("cascade"),
        unique("uq_media_jobs_project_key_rev").on(t.projectId, t.logicalKey, t.revision),
        unique("uq_media_jobs_project_idempotency").on(t.projectId, t.idempotencyKey),
        uniqueIndex("uq_media_jobs_provider_task")
            .on(t.provider, t.providerTaskId)
            .where(sql`${t.providerTaskId} IS NOT NULL`),
        index("idx_media_jobs_ws_active")
            .on(t.workspaceId, t.status)
            .where(sql`${t.finishedAt} IS NULL`),
        index("idx_media_jobs_project_created").on(t.projectId, t.createdAt.desc()),
        index("idx_media_jobs_poll_due")
            .on(t.status, t.nextPollAt)
            .where(sql`${t.status} IN ('queued', 'generating', 'cancelling')`),
    ],
);
