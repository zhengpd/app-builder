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
import { users } from "./identity.js";
import { projects } from "./projects.js";
import { messages } from "./conversations.js";
import { artifacts } from "./context-and-models.js";

export const projectOperations = pgTable(
    "project_operations",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" })
            .notNull()
            .references(() => projects.id, { onDelete: "cascade" }),
        initiatedByUserId: bigint("initiated_by_user_id", { mode: "bigint" })
            .notNull()
            .references(() => users.id),
        kind: text("kind").notNull(),
        status: text("status").notNull().default("queued"),
        phase: text("phase"),
        baseVersionId: bigint("base_version_id", { mode: "bigint" }),
        expectedCurrentVersionId: bigint("expected_current_version_id", { mode: "bigint" }),
        retryOfOperationId: bigint("retry_of_operation_id", { mode: "bigint" }),
        inputRevision: integer("input_revision").notNull().default(1),
        configSnapshot: jsonb("config_snapshot")
            .notNull()
            .default(sql`'{}'::jsonb`),
        budgetSnapshot: jsonb("budget_snapshot"),
        nextEventSequence: bigint("next_event_sequence", { mode: "bigint" })
            .notNull()
            .default(sql`1`),
        startedAt: timestamp("started_at", { withTimezone: true }),
        cancellationRequestedAt: timestamp("cancellation_requested_at", { withTimezone: true }),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        detailPurgedAt: timestamp("detail_purged_at", { withTimezone: true }),
        workerId: text("worker_id"),
        workerLeaseExpiresAt: timestamp("worker_lease_expires_at", { withTimezone: true }),
        errorCode: text("error_code"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_project_operations_input_rev", sql`${t.inputRevision} >= 1`),
        check("chk_project_operations_next_seq", sql`${t.nextEventSequence} >= 1`),
        check(
            "chk_project_operations_terminal_finished",
            sql`(${t.status} IN ('succeeded', 'failed', 'cancelled')) = (${t.finishedAt} IS NOT NULL)`,
        ),
        unique("uq_project_operations_project_id").on(t.projectId, t.id),
        foreignKey({
            name: "fk_project_operations_retry_of",
            columns: [t.projectId, t.retryOfOperationId],
            foreignColumns: [t.projectId, t.id],
        }),
        uniqueIndex("uq_project_operations_active_writer")
            .on(t.projectId)
            .where(sql`${t.kind} IN ('build', 'restore') AND ${t.finishedAt} IS NULL`),
        index("idx_project_operations_history").on(t.projectId, t.createdAt.desc(), t.id.desc()),
        index("idx_operations_detail_purge")
            .on(t.finishedAt, t.id)
            .where(sql`${t.finishedAt} IS NOT NULL AND ${t.detailPurgedAt} IS NULL`),
    ],
);

export const agentRuns = pgTable(
    "agent_runs",
    {
        operationId: bigint("operation_id", { mode: "bigint" })
            .primaryKey()
            .references(() => projectOperations.id, { onDelete: "cascade" }),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        conversationId: bigint("conversation_id", { mode: "bigint" }).notNull(),
        inputMessageId: bigint("input_message_id", { mode: "bigint" }).notNull(),
        approvedPlanArtifactId: bigint("approved_plan_artifact_id", { mode: "bigint" }),
        approvedDesignArtifactId: bigint("approved_design_artifact_id", {
            mode: "bigint",
        }).references((): AnyPgColumn => artifacts.id, { onDelete: "set null" }),
        orchestratorVersion: text("orchestrator_version").notNull(),
        runtimeVersion: text("runtime_version").notNull(),
        strategySnapshot: jsonb("strategy_snapshot")
            .notNull()
            .default(sql`'{}'::jsonb`),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        foreignKey({
            name: "fk_agent_runs_project_conv_msg",
            columns: [t.projectId, t.conversationId, t.inputMessageId],
            foreignColumns: [messages.projectId, messages.conversationId, messages.id],
        }),
        index("idx_agent_runs_approved_design_artifact")
            .on(t.approvedDesignArtifactId)
            .where(sql`${t.approvedDesignArtifactId} IS NOT NULL`),
    ],
);

export const projectRestores = pgTable("project_restores", {
    operationId: bigint("operation_id", { mode: "bigint" })
        .primaryKey()
        .references(() => projectOperations.id, { onDelete: "cascade" }),
    projectId: bigint("project_id", { mode: "bigint" }).notNull(),
    sourceVersionId: bigint("source_version_id", { mode: "bigint" }).notNull(),
    compatibilityReportId: bigint("compatibility_report_id", { mode: "bigint" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const operationInteractions = pgTable(
    "operation_interactions",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        operationId: bigint("operation_id", { mode: "bigint" }).notNull(),
        taskId: bigint("task_id", { mode: "bigint" }),
        kind: text("kind").notNull(),
        blockingScope: text("blocking_scope").notNull(),
        status: text("status").notNull().default("pending"),
        promptPayload: jsonb("prompt_payload").notNull(),
        bindingSnapshot: jsonb("binding_snapshot").notNull(),
        decisionPayload: jsonb("decision_payload"),
        answeredByUserId: bigint("answered_by_user_id", { mode: "bigint" }).references(
            () => users.id,
        ),
        expiresAt: timestamp("expires_at", { withTimezone: true }),
        resolvedAt: timestamp("resolved_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        foreignKey({
            name: "fk_interactions_project_op",
            columns: [t.projectId, t.operationId],
            foreignColumns: [projectOperations.projectId, projectOperations.id],
        }).onDelete("cascade"),
        check(
            "chk_interactions_pending_resolved",
            sql`(${t.status} = 'pending') = (${t.resolvedAt} IS NULL)`,
        ),
        uniqueIndex("uq_interactions_pending_op")
            .on(t.operationId)
            .where(sql`${t.blockingScope} = 'operation' AND ${t.status} = 'pending'`),
        uniqueIndex("uq_interactions_pending_task")
            .on(t.taskId)
            .where(sql`${t.blockingScope} = 'task' AND ${t.status} = 'pending'`),
    ],
);

export const operationInstructions = pgTable(
    "operation_instructions",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        operationId: bigint("operation_id", { mode: "bigint" }).notNull(),
        conversationId: bigint("conversation_id", { mode: "bigint" }).notNull(),
        messageId: bigint("message_id", { mode: "bigint" }).notNull(),
        clientSubmitId: text("client_submit_id").notNull(),
        deliveryMode: text("delivery_mode").notNull().default("steer"),
        status: text("status").notNull().default("pending"),
        scopeDecision: text("scope_decision"),
        appliedInputRevision: integer("applied_input_revision"),
        interruptedExecutionId: bigint("interrupted_execution_id", { mode: "bigint" }),
        interactionId: bigint("interaction_id", { mode: "bigint" }).references(
            () => operationInteractions.id,
        ),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        foreignKey({
            name: "fk_op_instructions_project_op",
            columns: [t.projectId, t.operationId],
            foreignColumns: [projectOperations.projectId, projectOperations.id],
        }).onDelete("cascade"),
        foreignKey({
            name: "fk_op_instructions_project_conv_msg",
            columns: [t.projectId, t.conversationId, t.messageId],
            foreignColumns: [messages.projectId, messages.conversationId, messages.id],
        }),
        unique("uq_op_instructions_client_submit").on(t.operationId, t.clientSubmitId),
        index("idx_op_instructions_unresolved")
            .on(t.operationId, t.createdAt)
            .where(sql`${t.status} IN ('pending', 'evaluating', 'awaiting_confirmation')`),
    ],
);

export const operationCheckpoints = pgTable(
    "operation_checkpoints",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        operationId: bigint("operation_id", { mode: "bigint" }).notNull(),
        kind: text("kind").notNull(),
        schemaVersion: integer("schema_version").notNull().default(1),
        inputRevision: integer("input_revision").notNull(),
        baseVersionId: bigint("base_version_id", { mode: "bigint" }),
        tempCommitOid: text("temp_commit_oid"),
        tempGitRef: text("temp_git_ref"),
        resumeCursor: jsonb("resume_cursor").notNull(),
        isActive: boolean("is_active").notNull().default(true),
        releasedAt: timestamp("released_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        foreignKey({
            name: "fk_op_checkpoints_project_op",
            columns: [t.projectId, t.operationId],
            foreignColumns: [projectOperations.projectId, projectOperations.id],
        }).onDelete("cascade"),
        index("idx_op_checkpoints_active")
            .on(t.operationId, t.createdAt.desc())
            .where(sql`${t.isActive} = true`),
    ],
);

export const operationEvents = pgTable(
    "operation_events",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        operationId: bigint("operation_id", { mode: "bigint" }).notNull(),
        sequence: bigint("sequence", { mode: "bigint" }).notNull(),
        eventType: text("event_type").notNull(),
        protocolVersion: integer("protocol_version").notNull().default(1),
        visibility: text("visibility").notNull(),
        taskId: bigint("task_id", { mode: "bigint" }),
        executionId: bigint("execution_id", { mode: "bigint" }),
        payload: jsonb("payload").notNull(),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_operation_events_seq_pos", sql`${t.sequence} >= 1`),
        foreignKey({
            name: "fk_op_events_project_op",
            columns: [t.projectId, t.operationId],
            foreignColumns: [projectOperations.projectId, projectOperations.id],
        }).onDelete("cascade"),
        unique("uq_operation_events_op_seq").on(t.operationId, t.sequence),
        index("idx_operation_events_visibility_seq").on(t.operationId, t.visibility, t.sequence),
    ],
);
