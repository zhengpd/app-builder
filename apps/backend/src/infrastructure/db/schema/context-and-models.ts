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
    numeric,
    pgTable,
    primaryKey,
    text,
    timestamp,
    unique,
    uniqueIndex,
} from "drizzle-orm/pg-core";
import { workspaces } from "./identity.js";
import { projects } from "./projects.js";
import { conversations } from "./conversations.js";
import { agentRuns, projectOperations } from "./operations.js";
import { agentExecutions, agentTasks } from "./agent-runtime.js";
import { mediaGenerationJobs } from "./media-jobs.js";

export const artifacts = pgTable(
    "artifacts",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        logicalKey: text("logical_key").notNull(),
        revision: integer("revision").notNull(),
        kind: text("kind").notNull(),
        sourceOperationId: bigint("source_operation_id", { mode: "bigint" }).references(
            () => projectOperations.id,
            { onDelete: "set null" },
        ),
        sourceExecutionId: bigint("source_execution_id", { mode: "bigint" }).references(
            () => agentExecutions.id,
            { onDelete: "set null" },
        ),
        baseVersionId: bigint("base_version_id", { mode: "bigint" }),
        inputRevision: integer("input_revision").notNull().default(1),
        contentJson: jsonb("content_json"),
        storageKey: text("storage_key"),
        sha256: text("sha256").notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_artifacts_revision_pos", sql`${t.revision} >= 1`),
        check(
            "chk_artifacts_content_or_storage",
            sql`${t.contentJson} IS NOT NULL OR ${t.storageKey} IS NOT NULL`,
        ),
        unique("uq_artifacts_project_key_rev").on(t.projectId, t.logicalKey, t.revision),
        unique("uq_artifacts_project_id").on(t.projectId, t.id),
    ],
);

export const artifactDependencies = pgTable(
    "artifact_dependencies",
    {
        artifactId: bigint("artifact_id", { mode: "bigint" })
            .notNull()
            .references(() => artifacts.id, { onDelete: "cascade" }),
        dependsOnArtifactId: bigint("depends_on_artifact_id", { mode: "bigint" })
            .notNull()
            .references(() => artifacts.id, { onDelete: "restrict" }),
    },
    (t) => [
        primaryKey({ columns: [t.artifactId, t.dependsOnArtifactId] }),
        check("chk_artifact_deps_not_self", sql`${t.artifactId} <> ${t.dependsOnArtifactId}`),
    ],
);

export const agentContextEpochs = pgTable(
    "agent_context_epochs",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        runId: bigint("run_id", { mode: "bigint" })
            .notNull()
            .references(() => agentRuns.operationId, { onDelete: "cascade" }),
        executionId: bigint("execution_id", { mode: "bigint" })
            .notNull()
            .references(() => agentExecutions.id, { onDelete: "cascade" }),
        epochNumber: integer("epoch_number").notNull(),
        prefixDigest: text("prefix_digest").notNull(),
        modelProvider: text("model_provider").notNull(),
        modelName: text("model_name").notNull(),
        providerContinuationMeta: jsonb("provider_continuation_meta"),
        status: text("status").notNull().default("active"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        closedAt: timestamp("closed_at", { withTimezone: true }),
    },
    (t) => [
        check("chk_context_epochs_num_pos", sql`${t.epochNumber} >= 1`),
        unique("uq_context_epochs_exec_num").on(t.executionId, t.epochNumber),
        uniqueIndex("uq_context_epochs_active_execution")
            .on(t.executionId)
            .where(sql`${t.status} = 'active'`),
    ],
);

export const agentMessages = pgTable(
    "agent_messages",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        operationId: bigint("operation_id", { mode: "bigint" })
            .notNull()
            .references(() => projectOperations.id, { onDelete: "cascade" }),
        executionId: bigint("execution_id", { mode: "bigint" })
            .notNull()
            .references(() => agentExecutions.id, { onDelete: "cascade" }),
        epochId: bigint("epoch_id", { mode: "bigint" })
            .notNull()
            .references(() => agentContextEpochs.id, { onDelete: "cascade" }),
        sequence: integer("sequence").notNull(),
        role: text("role").notNull(),
        contentBlocks: jsonb("content_blocks").notNull(),
        toolCallPairId: text("tool_call_pair_id"),
        turnIndex: integer("turn_index"),
        toolBatchId: text("tool_batch_id"),
        payloadObjectKey: text("payload_object_key"),
        tokenCount: integer("token_count"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_agent_messages_seq_pos", sql`${t.sequence} >= 1`),
        unique("uq_agent_messages_exec_epoch_seq").on(t.executionId, t.epochId, t.sequence),
        index("idx_agent_messages_operation").on(t.operationId),
    ],
);

export const agentContextCheckpoints = pgTable(
    "agent_context_checkpoints",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        operationId: bigint("operation_id", { mode: "bigint" })
            .notNull()
            .references(() => projectOperations.id, { onDelete: "cascade" }),
        executionId: bigint("execution_id", { mode: "bigint" })
            .notNull()
            .references(() => agentExecutions.id, { onDelete: "cascade" }),
        fromEpochId: bigint("from_epoch_id", { mode: "bigint" })
            .notNull()
            .references(() => agentContextEpochs.id, { onDelete: "cascade" }),
        toEpochId: bigint("to_epoch_id", { mode: "bigint" }).references(
            () => agentContextEpochs.id,
            {
                onDelete: "set null",
            },
        ),
        coveredThroughSequence: integer("covered_through_sequence").notNull(),
        inputRevision: integer("input_revision").notNull(),
        summaryPayload: jsonb("summary_payload").notNull(),
        verifiedAgainstRawAt: timestamp("verified_against_raw_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        uniqueIndex("uq_context_checkpoint_from_epoch")
            .on(t.fromEpochId)
            .where(sql`${t.toEpochId} IS NOT NULL`),
        index("idx_context_checkpoint_execution_created").on(
            t.executionId,
            t.createdAt.desc(),
            t.id.desc(),
        ),
    ],
);

export const projectMemories = pgTable(
    "project_memories",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        versionId: bigint("version_id", { mode: "bigint" }),
        category: text("category").notNull(),
        sourceType: text("source_type").notNull(),
        sourceRef: jsonb("source_ref").notNull(),
        content: text("content").notNull(),
        status: text("status").notNull().default("active"),
        supersededById: bigint("superseded_by_id", { mode: "bigint" }).references(
            (): AnyPgColumn => projectMemories.id,
        ),
        dedupeKey: text("dedupe_key"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        index("idx_project_memories_status_ver").on(t.projectId, t.status, t.versionId),
        uniqueIndex("uq_project_memories_dedupe")
            .on(t.projectId, t.dedupeKey)
            .where(sql`${t.dedupeKey} IS NOT NULL`),
    ],
);

export const conversationSummaries = pgTable(
    "conversation_summaries",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        conversationId: bigint("conversation_id", { mode: "bigint" }).notNull(),
        coveredThroughMessageSeq: bigint("covered_through_message_seq", {
            mode: "bigint",
        }).notNull(),
        boundVersionId: bigint("bound_version_id", { mode: "bigint" }),
        summaryText: text("summary_text").notNull(),
        structuredFacts: jsonb("structured_facts")
            .notNull()
            .default(sql`'{}'::jsonb`),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        foreignKey({
            name: "fk_conv_summaries_project_conv",
            columns: [t.projectId, t.conversationId],
            foreignColumns: [conversations.projectId, conversations.id],
        }).onDelete("cascade"),
        index("idx_conv_summaries_seq").on(t.conversationId, t.coveredThroughMessageSeq.desc()),
    ],
);

export const modelRequests = pgTable(
    "model_requests",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        workspaceId: bigint("workspace_id", { mode: "bigint" })
            .notNull()
            .references(() => workspaces.id),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        operationId: bigint("operation_id", { mode: "bigint" }).references(
            () => projectOperations.id,
            { onDelete: "cascade" },
        ),
        mediaJobId: bigint("media_job_id", { mode: "bigint" }).references(
            () => mediaGenerationJobs.id,
            { onDelete: "cascade" },
        ),
        backgroundJobKey: text("background_job_key"),
        taskId: bigint("task_id", { mode: "bigint" }).references(() => agentTasks.id, {
            onDelete: "set null",
        }),
        executionId: bigint("execution_id", { mode: "bigint" }).references(
            () => agentExecutions.id,
            { onDelete: "set null" },
        ),
        epochId: bigint("epoch_id", { mode: "bigint" }).references(() => agentContextEpochs.id, {
            onDelete: "set null",
        }),
        purpose: text("purpose").notNull(),
        provider: text("provider").notNull(),
        endpointId: text("endpoint_id").notNull(),
        modelName: text("model_name").notNull(),
        providerRequestId: text("provider_request_id"),
        status: text("status").notNull().default("in_flight"),
        usageSource: text("usage_source").notNull().default("unknown"),
        totalInputTokens: bigint("total_input_tokens", { mode: "bigint" }),
        uncachedInputTokens: bigint("uncached_input_tokens", { mode: "bigint" }),
        cacheReadTokens: bigint("cache_read_tokens", { mode: "bigint" }),
        cacheWriteTokens: bigint("cache_write_tokens", { mode: "bigint" }),
        outputTokens: bigint("output_tokens", { mode: "bigint" }),
        reasoningTokens: bigint("reasoning_tokens", { mode: "bigint" }),
        providerUsageRaw: jsonb("provider_usage_raw"),
        pricingSnapshot: jsonb("pricing_snapshot").notNull(),
        costAmount: numeric("cost_amount", { precision: 18, scale: 8 }),
        costCurrency: text("cost_currency").notNull().default("USD"),
        ttftMs: bigint("ttft_ms", { mode: "bigint" }),
        durationMs: bigint("duration_ms", { mode: "bigint" }),
        errorCode: text("error_code"),
        startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check(
            "chk_model_requests_owner",
            sql`${t.operationId} IS NOT NULL OR ${t.mediaJobId} IS NOT NULL OR ${t.backgroundJobKey} IS NOT NULL`,
        ),
        index("idx_model_requests_op_created").on(t.operationId, t.createdAt),
        index("idx_model_requests_media_job")
            .on(t.mediaJobId, t.createdAt)
            .where(sql`${t.mediaJobId} IS NOT NULL`),
        index("idx_model_requests_bg_job")
            .on(t.backgroundJobKey, t.createdAt)
            .where(sql`${t.backgroundJobKey} IS NOT NULL`),
        index("idx_model_requests_ws_created").on(t.workspaceId, t.createdAt.desc()),
        index("idx_model_requests_provider_model").on(t.provider, t.modelName, t.createdAt.desc()),
    ],
);

export const usageReservations = pgTable(
    "usage_reservations",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        operationId: bigint("operation_id", { mode: "bigint" }).references(
            () => projectOperations.id,
            { onDelete: "cascade" },
        ),
        mediaJobId: bigint("media_job_id", { mode: "bigint" }).references(
            () => mediaGenerationJobs.id,
            { onDelete: "cascade" },
        ),
        backgroundJobKey: text("background_job_key"),
        executionId: bigint("execution_id", { mode: "bigint" }).references(
            () => agentExecutions.id,
            { onDelete: "set null" },
        ),
        modelRequestId: bigint("model_request_id", { mode: "bigint" }).references(
            () => modelRequests.id,
            { onDelete: "set null" },
        ),
        reservedTokens: bigint("reserved_tokens", { mode: "bigint" }).notNull(),
        reservedCost: numeric("reserved_cost", { precision: 18, scale: 8 }).notNull(),
        costCurrency: text("cost_currency").notNull().default("USD"),
        status: text("status").notNull().default("reserved"),
        settledCost: numeric("settled_cost", { precision: 18, scale: 8 }),
        expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check(
            "chk_usage_reservations_owner",
            sql`${t.operationId} IS NOT NULL OR ${t.mediaJobId} IS NOT NULL OR ${t.backgroundJobKey} IS NOT NULL`,
        ),
        check("chk_usage_reservations_tokens_nonneg", sql`${t.reservedTokens} >= 0`),
        check("chk_usage_reservations_cost_nonneg", sql`${t.reservedCost} >= 0`),
        index("idx_usage_reservations_open")
            .on(t.operationId, t.status)
            .where(sql`${t.status} IN ('reserved', 'pending_reconciliation')`),
        index("idx_usage_reservations_media_open")
            .on(t.mediaJobId, t.status)
            .where(
                sql`${t.mediaJobId} IS NOT NULL AND ${t.status} IN ('reserved', 'pending_reconciliation')`,
            ),
        index("idx_usage_reservations_bg_open")
            .on(t.backgroundJobKey, t.status)
            .where(
                sql`${t.backgroundJobKey} IS NOT NULL AND ${t.status} IN ('reserved', 'pending_reconciliation')`,
            ),
        index("idx_usage_reservations_model_request").on(t.modelRequestId),
    ],
);

export const operationUsageSummaries = pgTable(
    "operation_usage_summaries",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        workspaceId: bigint("workspace_id", { mode: "bigint" })
            .notNull()
            .references(() => workspaces.id),
        projectId: bigint("project_id", { mode: "bigint" }).references(() => projects.id, {
            onDelete: "set null",
        }),
        operationId: bigint("operation_id", { mode: "bigint" })
            .unique()
            .references(() => projectOperations.id, { onDelete: "set null" }),
        mediaJobId: bigint("media_job_id", { mode: "bigint" })
            .unique()
            .references(() => mediaGenerationJobs.id, { onDelete: "set null" }),
        backgroundJobKey: text("background_job_key").unique(),
        operationKind: text("operation_kind").notNull(),
        operationOutcome: text("operation_outcome"),
        requestCount: integer("request_count").notNull().default(0),
        failedRequestCount: integer("failed_request_count").notNull().default(0),
        totalInputTokens: bigint("total_input_tokens", { mode: "bigint" })
            .notNull()
            .default(sql`0`),
        cacheReadTokens: bigint("cache_read_tokens", { mode: "bigint" })
            .notNull()
            .default(sql`0`),
        cacheWriteTokens: bigint("cache_write_tokens", { mode: "bigint" })
            .notNull()
            .default(sql`0`),
        outputTokens: bigint("output_tokens", { mode: "bigint" })
            .notNull()
            .default(sql`0`),
        reasoningTokens: bigint("reasoning_tokens", { mode: "bigint" })
            .notNull()
            .default(sql`0`),
        totalCost: numeric("total_cost", { precision: 18, scale: 8 }).notNull().default("0"),
        costCurrency: text("cost_currency").notNull().default("USD"),
        providerModelBreakdown: jsonb("provider_model_breakdown")
            .notNull()
            .default(sql`'{}'::jsonb`),
        hasUnknownUsage: boolean("has_unknown_usage").notNull().default(false),
        hasPendingReconciliation: boolean("has_pending_reconciliation").notNull().default(false),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        index("idx_op_usage_summaries_ws_finished").on(t.workspaceId, t.finishedAt.desc()),
        index("idx_op_usage_summaries_project")
            .on(t.projectId)
            .where(sql`${t.projectId} IS NOT NULL`),
    ],
);
