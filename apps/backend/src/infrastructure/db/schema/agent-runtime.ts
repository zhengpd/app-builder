import { sql } from "drizzle-orm";
import {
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
import { agentRuns, projectOperations } from "./operations.js";

export const agentTasks = pgTable(
    "agent_tasks",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        runId: bigint("run_id", { mode: "bigint" })
            .notNull()
            .references(() => agentRuns.operationId, { onDelete: "cascade" }),
        role: text("role").notNull(),
        kind: text("kind").notNull(),
        title: text("title").notNull(),
        goal: text("goal").notNull(),
        status: text("status").notNull().default("pending"),
        inputRevision: integer("input_revision").notNull(),
        currentExecutionId: bigint("current_execution_id", { mode: "bigint" }),
        attemptCount: integer("attempt_count").notNull().default(0),
        maxAttempts: integer("max_attempts").notNull().default(3),
        inputArtifactIds: jsonb("input_artifact_ids")
            .notNull()
            .default(sql`'[]'::jsonb`),
        outputArtifactId: bigint("output_artifact_id", { mode: "bigint" }),
        errorCode: text("error_code"),
        startedAt: timestamp("started_at", { withTimezone: true }),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_agent_tasks_attempts", sql`${t.attemptCount} >= 0 AND ${t.maxAttempts} >= 1`),
        unique("uq_agent_tasks_run_id").on(t.runId, t.id),
        index("idx_agent_tasks_run_status").on(t.runId, t.status),
        index("idx_agent_tasks_project_status").on(t.projectId, t.status),
    ],
);

export const agentTaskDependencies = pgTable(
    "agent_task_dependencies",
    {
        runId: bigint("run_id", { mode: "bigint" }).notNull(),
        taskId: bigint("task_id", { mode: "bigint" }).notNull(),
        dependsOnTaskId: bigint("depends_on_task_id", { mode: "bigint" }).notNull(),
    },
    (t) => [
        primaryKey({ columns: [t.runId, t.taskId, t.dependsOnTaskId] }),
        check("chk_task_deps_not_self", sql`${t.taskId} <> ${t.dependsOnTaskId}`),
        foreignKey({
            name: "fk_task_deps_task",
            columns: [t.runId, t.taskId],
            foreignColumns: [agentTasks.runId, agentTasks.id],
        }).onDelete("cascade"),
        foreignKey({
            name: "fk_task_deps_depends_on",
            columns: [t.runId, t.dependsOnTaskId],
            foreignColumns: [agentTasks.runId, agentTasks.id],
        }).onDelete("cascade"),
    ],
);

export const agentExecutions = pgTable(
    "agent_executions",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        projectId: bigint("project_id", { mode: "bigint" }).notNull(),
        runId: bigint("run_id", { mode: "bigint" }).notNull(),
        taskId: bigint("task_id", { mode: "bigint" }).notNull(),
        attemptNumber: integer("attempt_number").notNull(),
        status: text("status").notNull().default("created"),
        workerId: text("worker_id"),
        leaseGeneration: bigint("lease_generation", { mode: "bigint" })
            .notNull()
            .default(sql`1`),
        leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
        heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
        sandboxId: bigint("sandbox_id", { mode: "bigint" }),
        modelProfileSnapshot: jsonb("model_profile_snapshot").notNull(),
        roleVersion: text("role_version").notNull(),
        toolsetVersion: text("toolset_version").notNull(),
        resultArtifactId: bigint("result_artifact_id", { mode: "bigint" }),
        errorCode: text("error_code"),
        startedAt: timestamp("started_at", { withTimezone: true }),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_agent_executions_attempt_pos", sql`${t.attemptNumber} >= 1`),
        check("chk_agent_executions_lease_gen_pos", sql`${t.leaseGeneration} >= 1`),
        foreignKey({
            name: "fk_agent_executions_run_task",
            columns: [t.runId, t.taskId],
            foreignColumns: [agentTasks.runId, agentTasks.id],
        }).onDelete("cascade"),
        unique("uq_agent_executions_task_attempt").on(t.taskId, t.attemptNumber),
        uniqueIndex("uq_agent_executions_live_task")
            .on(t.taskId)
            .where(sql`${t.status} IN ('created', 'running')`),
        index("idx_agent_executions_running_lease")
            .on(t.leaseExpiresAt)
            .where(sql`${t.status} = 'running'`),
    ],
);

export const agentSteps = pgTable(
    "agent_steps",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        operationId: bigint("operation_id", { mode: "bigint" })
            .notNull()
            .references(() => projectOperations.id, { onDelete: "cascade" }),
        taskId: bigint("task_id", { mode: "bigint" })
            .notNull()
            .references(() => agentTasks.id, { onDelete: "cascade" }),
        executionId: bigint("execution_id", { mode: "bigint" })
            .notNull()
            .references(() => agentExecutions.id, { onDelete: "cascade" }),
        sequence: integer("sequence").notNull(),
        kind: text("kind").notNull(),
        title: text("title").notNull(),
        summary: text("summary"),
        status: text("status").notNull().default("running"),
        artifactId: bigint("artifact_id", { mode: "bigint" }),
        durationMs: bigint("duration_ms", { mode: "bigint" }),
        startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
        finishedAt: timestamp("finished_at", { withTimezone: true }),
    },
    (t) => [
        check("chk_agent_steps_seq_pos", sql`${t.sequence} >= 1`),
        unique("uq_agent_steps_exec_seq").on(t.executionId, t.sequence),
    ],
);

export const agentToolCalls = pgTable(
    "agent_tool_calls",
    {
        id: bigint("id", { mode: "bigint" }).generatedAlwaysAsIdentity().primaryKey(),
        publicId: text("public_id").notNull().unique(),
        operationId: bigint("operation_id", { mode: "bigint" })
            .notNull()
            .references(() => projectOperations.id, { onDelete: "cascade" }),
        taskId: bigint("task_id", { mode: "bigint" })
            .notNull()
            .references(() => agentTasks.id, { onDelete: "cascade" }),
        executionId: bigint("execution_id", { mode: "bigint" })
            .notNull()
            .references(() => agentExecutions.id, { onDelete: "cascade" }),
        stepId: bigint("step_id", { mode: "bigint" }).references(() => agentSteps.id, {
            onDelete: "set null",
        }),
        sequence: integer("sequence").notNull(),
        toolName: text("tool_name").notNull(),
        modelToolCallId: text("model_tool_call_id"),
        status: text("status").notNull().default("pending"),
        sideEffectLevel: text("side_effect_level").notNull(),
        externalOpId: text("external_op_id"),
        sanitizedArgs: jsonb("sanitized_args").notNull(),
        resultSummary: jsonb("result_summary"),
        resultObjectKey: text("result_object_key"),
        durationMs: bigint("duration_ms", { mode: "bigint" }),
        errorCode: text("error_code"),
        createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
        check("chk_agent_tool_calls_seq_pos", sql`${t.sequence} >= 1`),
        unique("uq_agent_tool_calls_exec_seq").on(t.executionId, t.sequence),
        index("idx_agent_tool_calls_unknown")
            .on(t.operationId, t.status)
            .where(sql`${t.status} = 'unknown'`),
    ],
);
