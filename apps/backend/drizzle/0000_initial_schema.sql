CREATE TABLE "sessions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sessions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"user_id" bigint NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "users_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"kind" text DEFAULT 'anonymous' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"locale" text DEFAULT 'zh-CN' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
CREATE TABLE "workspace_members" (
	"workspace_id" bigint NOT NULL,
	"user_id" bigint NOT NULL,
	"role" text DEFAULT 'owner' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_members_workspace_id_user_id_pk" PRIMARY KEY("workspace_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "workspace_recovery_attempts" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "workspace_recovery_attempts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"workspace_id" bigint NOT NULL,
	"old_recovery_code_id" bigint NOT NULL,
	"pending_new_code_hash" text NOT NULL,
	"device_token_hash" text NOT NULL,
	"confirm_idempotency_key" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"result_session_id" bigint,
	"result_recovery_code_id" bigint,
	"encrypted_result_session_token" text,
	"key_version" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_recovery_attempts_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "workspace_recovery_attempts_pending_new_code_hash_unique" UNIQUE("pending_new_code_hash"),
	CONSTRAINT "workspace_recovery_attempts_device_token_hash_unique" UNIQUE("device_token_hash"),
	CONSTRAINT "chk_recovery_attempts_completed" CHECK (("workspace_recovery_attempts"."status" = 'completed') = ("workspace_recovery_attempts"."confirmed_at" IS NOT NULL AND "workspace_recovery_attempts"."result_session_id" IS NOT NULL AND "workspace_recovery_attempts"."result_recovery_code_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "workspace_recovery_codes" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "workspace_recovery_codes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"workspace_id" bigint NOT NULL,
	"code_hash" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"issued_by_session_id" bigint,
	"consumed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_recovery_codes_code_hash_unique" UNIQUE("code_hash"),
	CONSTRAINT "chk_recovery_codes_consumed_at" CHECK (("workspace_recovery_codes"."status" = 'consumed') = ("workspace_recovery_codes"."consumed_at" IS NOT NULL)),
	CONSTRAINT "chk_recovery_codes_revoked_at" CHECK (("workspace_recovery_codes"."status" = 'revoked') = ("workspace_recovery_codes"."revoked_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "workspaces_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"kind" text DEFAULT 'personal' NOT NULL,
	"owner_user_id" bigint NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
CREATE TABLE "asset_redistribution_grants" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "asset_redistribution_grants_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"asset_id" bigint NOT NULL,
	"granted_by_user_id" bigint NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assets" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "assets_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"workspace_id" bigint NOT NULL,
	"project_id" bigint,
	"uploaded_by_user_id" bigint,
	"source" text NOT NULL,
	"mime_type" text NOT NULL,
	"original_filename" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"storage_key" text NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assets_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "assets_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "uq_assets_project_id" UNIQUE("project_id","id"),
	CONSTRAINT "chk_assets_size_nonnegative" CHECK ("assets"."size_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "idempotency_keys_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"actor_scope" text NOT NULL,
	"operation_type" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"status" text DEFAULT 'in_progress' NOT NULL,
	"response_status_code" integer,
	"response_payload" jsonb,
	"resource_type" text,
	"resource_id" bigint,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_idempotency_actor_op_key" UNIQUE("actor_scope","operation_type","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "project_origins" (
	"project_id" bigint PRIMARY KEY NOT NULL,
	"origin_kind" text DEFAULT 'remix' NOT NULL,
	"source_project_id" bigint,
	"source_version_id" bigint,
	"source_share_id" bigint,
	"source_version_number" bigint NOT NULL,
	"copied_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_remix_grants" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "project_remix_grants_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"share_id" bigint NOT NULL,
	"version_id" bigint NOT NULL,
	"granted_by_user_id" bigint NOT NULL,
	"asset_manifest_digest" text NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_shares" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "project_shares_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"created_by_user_id" bigint NOT NULL,
	"token_hash" text NOT NULL,
	"encrypted_token" text NOT NULL,
	"key_version" text NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_shares_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "project_shares_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "uq_project_shares_project_id" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "projects_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"workspace_id" bigint NOT NULL,
	"created_by_user_id" bigint NOT NULL,
	"name" text NOT NULL,
	"name_source" text DEFAULT 'auto' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"current_version_id" bigint,
	"thumbnail_asset_id" bigint,
	"archived_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"purge_after" timestamp with time zone,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "chk_projects_active_deleted" CHECK (("projects"."status" = 'active') = ("projects"."deleted_at" IS NULL AND "projects"."purge_after" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "acceptance_criteria" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "acceptance_criteria_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"requirement_id" bigint,
	"logical_key" text NOT NULL,
	"revision" integer NOT NULL,
	"category" text NOT NULL,
	"severity" text DEFAULT 'blocking' NOT NULL,
	"description" text NOT NULL,
	"assertion_spec" jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"superseded_by_id" bigint,
	"change_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "acceptance_criteria_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_acceptance_criteria_key_rev" UNIQUE("project_id","logical_key","revision"),
	CONSTRAINT "uq_acceptance_criteria_project_id" UNIQUE("project_id","id"),
	CONSTRAINT "chk_acceptance_criteria_revision" CHECK ("acceptance_criteria"."revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "acceptance_set_items" (
	"acceptance_set_id" bigint NOT NULL,
	"criterion_id" bigint NOT NULL,
	CONSTRAINT "acceptance_set_items_acceptance_set_id_criterion_id_pk" PRIMARY KEY("acceptance_set_id","criterion_id")
);
--> statement-breakpoint
CREATE TABLE "acceptance_sets" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "acceptance_sets_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"digest" text NOT NULL,
	"created_by_operation_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_acceptance_sets_project_id" UNIQUE("project_id","id"),
	CONSTRAINT "uq_acceptance_sets_project_digest" UNIQUE("project_id","digest")
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "conversations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"created_by_user_id" bigint NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"next_message_sequence" bigint DEFAULT 1 NOT NULL,
	"last_message_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversations_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_conversations_project_id" UNIQUE("project_id","id"),
	CONSTRAINT "chk_conversations_next_seq" CHECK ("conversations"."next_message_sequence" >= 1)
);
--> statement-breakpoint
CREATE TABLE "message_assets" (
	"message_id" bigint NOT NULL,
	"asset_id" bigint NOT NULL,
	"usage_kind" text NOT NULL,
	"sort_order" integer NOT NULL,
	"selection_meta" jsonb,
	CONSTRAINT "message_assets_message_id_sort_order_pk" PRIMARY KEY("message_id","sort_order"),
	CONSTRAINT "chk_message_assets_sort_order" CHECK ("message_assets"."sort_order" >= 0)
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "messages_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"conversation_id" bigint NOT NULL,
	"sequence" bigint NOT NULL,
	"role" text NOT NULL,
	"type" text NOT NULL,
	"status" text DEFAULT 'completed' NOT NULL,
	"content" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"client_message_id" text,
	"operation_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_messages_conversation_seq" UNIQUE("conversation_id","sequence"),
	CONSTRAINT "uq_messages_project_conv_id" UNIQUE("project_id","conversation_id","id"),
	CONSTRAINT "chk_messages_sequence_pos" CHECK ("messages"."sequence" >= 1)
);
--> statement-breakpoint
CREATE TABLE "project_requirements" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "project_requirements_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"logical_key" text NOT NULL,
	"revision" integer NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"source_type" text NOT NULL,
	"source_ref_id" bigint,
	"status" text DEFAULT 'active' NOT NULL,
	"superseded_by_id" bigint,
	"change_reason" text,
	"introduced_in_operation_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_requirements_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_project_requirements_key_rev" UNIQUE("project_id","logical_key","revision"),
	CONSTRAINT "uq_project_requirements_project_id" UNIQUE("project_id","id"),
	CONSTRAINT "chk_project_requirements_revision" CHECK ("project_requirements"."revision" >= 1)
);
--> statement-breakpoint
CREATE TABLE "agent_runs" (
	"operation_id" bigint PRIMARY KEY NOT NULL,
	"project_id" bigint NOT NULL,
	"conversation_id" bigint NOT NULL,
	"input_message_id" bigint NOT NULL,
	"approved_plan_artifact_id" bigint,
	"orchestrator_version" text NOT NULL,
	"runtime_version" text NOT NULL,
	"strategy_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "operation_checkpoints" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "operation_checkpoints_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"kind" text NOT NULL,
	"schema_version" integer DEFAULT 1 NOT NULL,
	"input_revision" integer NOT NULL,
	"base_version_id" bigint,
	"temp_commit_oid" text,
	"temp_git_ref" text,
	"resume_cursor" jsonb NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operation_checkpoints_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
CREATE TABLE "operation_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "operation_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"sequence" bigint NOT NULL,
	"event_type" text NOT NULL,
	"protocol_version" integer DEFAULT 1 NOT NULL,
	"visibility" text NOT NULL,
	"task_id" bigint,
	"execution_id" bigint,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_operation_events_op_seq" UNIQUE("operation_id","sequence"),
	CONSTRAINT "chk_operation_events_seq_pos" CHECK ("operation_events"."sequence" >= 1)
);
--> statement-breakpoint
CREATE TABLE "operation_instructions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "operation_instructions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"conversation_id" bigint NOT NULL,
	"message_id" bigint NOT NULL,
	"client_submit_id" text NOT NULL,
	"delivery_mode" text DEFAULT 'steer' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"scope_decision" text,
	"applied_input_revision" integer,
	"interrupted_execution_id" bigint,
	"interaction_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operation_instructions_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_op_instructions_client_submit" UNIQUE("operation_id","client_submit_id")
);
--> statement-breakpoint
CREATE TABLE "operation_interactions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "operation_interactions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"task_id" bigint,
	"kind" text NOT NULL,
	"blocking_scope" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"prompt_payload" jsonb NOT NULL,
	"binding_snapshot" jsonb NOT NULL,
	"decision_payload" jsonb,
	"answered_by_user_id" bigint,
	"expires_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operation_interactions_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "chk_interactions_pending_resolved" CHECK (("operation_interactions"."status" = 'pending') = ("operation_interactions"."resolved_at" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "project_operations" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "project_operations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"initiated_by_user_id" bigint NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"phase" text,
	"base_version_id" bigint,
	"expected_current_version_id" bigint,
	"retry_of_operation_id" bigint,
	"input_revision" integer DEFAULT 1 NOT NULL,
	"config_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"budget_snapshot" jsonb,
	"next_event_sequence" bigint DEFAULT 1 NOT NULL,
	"started_at" timestamp with time zone,
	"cancellation_requested_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"detail_purged_at" timestamp with time zone,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_operations_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_project_operations_project_id" UNIQUE("project_id","id"),
	CONSTRAINT "chk_project_operations_input_rev" CHECK ("project_operations"."input_revision" >= 1),
	CONSTRAINT "chk_project_operations_next_seq" CHECK ("project_operations"."next_event_sequence" >= 1),
	CONSTRAINT "chk_project_operations_terminal_finished" CHECK (("project_operations"."status" IN ('succeeded', 'failed', 'cancelled')) = ("project_operations"."finished_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "project_restores" (
	"operation_id" bigint PRIMARY KEY NOT NULL,
	"project_id" bigint NOT NULL,
	"source_version_id" bigint NOT NULL,
	"compatibility_report_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_executions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agent_executions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"run_id" bigint NOT NULL,
	"task_id" bigint NOT NULL,
	"attempt_number" integer NOT NULL,
	"status" text DEFAULT 'created' NOT NULL,
	"worker_id" text,
	"lease_generation" bigint DEFAULT 1 NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"heartbeat_at" timestamp with time zone,
	"sandbox_id" bigint,
	"model_profile_snapshot" jsonb NOT NULL,
	"role_version" text NOT NULL,
	"toolset_version" text NOT NULL,
	"result_artifact_id" bigint,
	"error_code" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_executions_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_agent_executions_task_attempt" UNIQUE("task_id","attempt_number"),
	CONSTRAINT "chk_agent_executions_attempt_pos" CHECK ("agent_executions"."attempt_number" >= 1),
	CONSTRAINT "chk_agent_executions_lease_gen_pos" CHECK ("agent_executions"."lease_generation" >= 1)
);
--> statement-breakpoint
CREATE TABLE "agent_steps" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agent_steps_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"operation_id" bigint NOT NULL,
	"task_id" bigint NOT NULL,
	"execution_id" bigint NOT NULL,
	"sequence" integer NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"summary" text,
	"status" text DEFAULT 'running' NOT NULL,
	"artifact_id" bigint,
	"duration_ms" bigint,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "agent_steps_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_agent_steps_exec_seq" UNIQUE("execution_id","sequence"),
	CONSTRAINT "chk_agent_steps_seq_pos" CHECK ("agent_steps"."sequence" >= 1)
);
--> statement-breakpoint
CREATE TABLE "agent_task_dependencies" (
	"run_id" bigint NOT NULL,
	"task_id" bigint NOT NULL,
	"depends_on_task_id" bigint NOT NULL,
	CONSTRAINT "agent_task_dependencies_run_id_task_id_depends_on_task_id_pk" PRIMARY KEY("run_id","task_id","depends_on_task_id"),
	CONSTRAINT "chk_task_deps_not_self" CHECK ("agent_task_dependencies"."task_id" <> "agent_task_dependencies"."depends_on_task_id")
);
--> statement-breakpoint
CREATE TABLE "agent_tasks" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agent_tasks_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"run_id" bigint NOT NULL,
	"role" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"goal" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"input_revision" integer NOT NULL,
	"current_execution_id" bigint,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"input_artifact_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"output_artifact_id" bigint,
	"error_code" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_tasks_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_agent_tasks_run_id" UNIQUE("run_id","id"),
	CONSTRAINT "chk_agent_tasks_attempts" CHECK ("agent_tasks"."attempt_count" >= 0 AND "agent_tasks"."max_attempts" >= 1)
);
--> statement-breakpoint
CREATE TABLE "agent_tool_calls" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agent_tool_calls_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"operation_id" bigint NOT NULL,
	"task_id" bigint NOT NULL,
	"execution_id" bigint NOT NULL,
	"step_id" bigint,
	"sequence" integer NOT NULL,
	"tool_name" text NOT NULL,
	"model_tool_call_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"side_effect_level" text NOT NULL,
	"external_op_id" text,
	"sanitized_args" jsonb NOT NULL,
	"result_summary" jsonb,
	"result_object_key" text,
	"duration_ms" bigint,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_tool_calls_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_agent_tool_calls_exec_seq" UNIQUE("execution_id","sequence"),
	CONSTRAINT "chk_agent_tool_calls_seq_pos" CHECK ("agent_tool_calls"."sequence" >= 1)
);
--> statement-breakpoint
CREATE TABLE "agent_context_checkpoints" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agent_context_checkpoints_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"execution_id" bigint NOT NULL,
	"from_epoch_id" bigint NOT NULL,
	"to_epoch_id" bigint,
	"covered_through_sequence" integer NOT NULL,
	"input_revision" integer NOT NULL,
	"summary_payload" jsonb NOT NULL,
	"verified_against_raw_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_context_epochs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agent_context_epochs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"run_id" bigint NOT NULL,
	"execution_id" bigint NOT NULL,
	"epoch_number" integer NOT NULL,
	"prefix_digest" text NOT NULL,
	"model_provider" text NOT NULL,
	"model_name" text NOT NULL,
	"provider_continuation_meta" jsonb,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "uq_context_epochs_exec_num" UNIQUE("execution_id","epoch_number"),
	CONSTRAINT "chk_context_epochs_num_pos" CHECK ("agent_context_epochs"."epoch_number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "agent_messages" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agent_messages_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"execution_id" bigint NOT NULL,
	"epoch_id" bigint NOT NULL,
	"sequence" integer NOT NULL,
	"role" text NOT NULL,
	"content_blocks" jsonb NOT NULL,
	"tool_call_pair_id" text,
	"payload_object_key" text,
	"token_count" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_agent_messages_exec_epoch_seq" UNIQUE("execution_id","epoch_id","sequence"),
	CONSTRAINT "chk_agent_messages_seq_pos" CHECK ("agent_messages"."sequence" >= 1)
);
--> statement-breakpoint
CREATE TABLE "artifact_dependencies" (
	"artifact_id" bigint NOT NULL,
	"depends_on_artifact_id" bigint NOT NULL,
	CONSTRAINT "artifact_dependencies_artifact_id_depends_on_artifact_id_pk" PRIMARY KEY("artifact_id","depends_on_artifact_id"),
	CONSTRAINT "chk_artifact_deps_not_self" CHECK ("artifact_dependencies"."artifact_id" <> "artifact_dependencies"."depends_on_artifact_id")
);
--> statement-breakpoint
CREATE TABLE "artifacts" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "artifacts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"logical_key" text NOT NULL,
	"revision" integer NOT NULL,
	"kind" text NOT NULL,
	"source_operation_id" bigint,
	"source_execution_id" bigint,
	"base_version_id" bigint,
	"input_revision" integer DEFAULT 1 NOT NULL,
	"content_json" jsonb,
	"storage_key" text,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifacts_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_artifacts_project_key_rev" UNIQUE("project_id","logical_key","revision"),
	CONSTRAINT "uq_artifacts_project_id" UNIQUE("project_id","id"),
	CONSTRAINT "chk_artifacts_revision_pos" CHECK ("artifacts"."revision" >= 1),
	CONSTRAINT "chk_artifacts_content_or_storage" CHECK ("artifacts"."content_json" IS NOT NULL OR "artifacts"."storage_key" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "conversation_summaries" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "conversation_summaries_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"conversation_id" bigint NOT NULL,
	"covered_through_message_seq" bigint NOT NULL,
	"bound_version_id" bigint,
	"summary_text" text NOT NULL,
	"structured_facts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_requests" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "model_requests_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"workspace_id" bigint NOT NULL,
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"task_id" bigint,
	"execution_id" bigint,
	"epoch_id" bigint,
	"purpose" text NOT NULL,
	"provider" text NOT NULL,
	"endpoint_id" text NOT NULL,
	"model_name" text NOT NULL,
	"provider_request_id" text,
	"status" text DEFAULT 'in_flight' NOT NULL,
	"usage_source" text DEFAULT 'unknown' NOT NULL,
	"total_input_tokens" bigint,
	"uncached_input_tokens" bigint,
	"cache_read_tokens" bigint,
	"cache_write_tokens" bigint,
	"output_tokens" bigint,
	"reasoning_tokens" bigint,
	"provider_usage_raw" jsonb,
	"pricing_snapshot" jsonb NOT NULL,
	"cost_amount" numeric(18, 8),
	"cost_currency" text DEFAULT 'USD' NOT NULL,
	"ttft_ms" bigint,
	"duration_ms" bigint,
	"error_code" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_requests_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
CREATE TABLE "operation_usage_summaries" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "operation_usage_summaries_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"workspace_id" bigint NOT NULL,
	"project_id" bigint,
	"operation_id" bigint,
	"operation_kind" text NOT NULL,
	"operation_outcome" text,
	"request_count" integer DEFAULT 0 NOT NULL,
	"failed_request_count" integer DEFAULT 0 NOT NULL,
	"total_input_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_read_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_write_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"reasoning_tokens" bigint DEFAULT 0 NOT NULL,
	"total_cost" numeric(18, 8) DEFAULT '0' NOT NULL,
	"cost_currency" text DEFAULT 'USD' NOT NULL,
	"provider_model_breakdown" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"has_unknown_usage" boolean DEFAULT false NOT NULL,
	"has_pending_reconciliation" boolean DEFAULT false NOT NULL,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operation_usage_summaries_operation_id_unique" UNIQUE("operation_id")
);
--> statement-breakpoint
CREATE TABLE "project_memories" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "project_memories_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"version_id" bigint,
	"category" text NOT NULL,
	"source_type" text NOT NULL,
	"source_ref" jsonb NOT NULL,
	"content" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"superseded_by_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_memories_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
CREATE TABLE "usage_reservations" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "usage_reservations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"execution_id" bigint,
	"model_request_id" bigint,
	"reserved_tokens" bigint NOT NULL,
	"reserved_cost" numeric(18, 8) NOT NULL,
	"cost_currency" text DEFAULT 'USD' NOT NULL,
	"status" text DEFAULT 'reserved' NOT NULL,
	"settled_cost" numeric(18, 8),
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_usage_reservations_tokens_nonneg" CHECK ("usage_reservations"."reserved_tokens" >= 0),
	CONSTRAINT "chk_usage_reservations_cost_nonneg" CHECK ("usage_reservations"."reserved_cost" >= 0)
);
--> statement-breakpoint
CREATE TABLE "delivery_candidates" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "delivery_candidates_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"repository_id" bigint NOT NULL,
	"commit_oid" text NOT NULL,
	"git_ref" text NOT NULL,
	"base_version_id" bigint,
	"expected_current_version_id" bigint,
	"build_id" bigint,
	"acceptance_set_id" bigint,
	"latest_verification_run_id" bigint,
	"impact_assessment_artifact_id" bigint,
	"impact_level" text DEFAULT 'unassessed' NOT NULL,
	"requires_confirmation" boolean DEFAULT false NOT NULL,
	"had_public_confirmation_gate" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'created' NOT NULL,
	"committed_version_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delivery_candidates_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_delivery_candidates_project_id" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "project_builds" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "project_builds_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"repository_id" bigint NOT NULL,
	"commit_oid" text NOT NULL,
	"git_ref" text NOT NULL,
	"template_version" text NOT NULL,
	"runtime_version" text NOT NULL,
	"image_digest" text NOT NULL,
	"lockfile_digest" text NOT NULL,
	"build_config_snapshot" jsonb NOT NULL,
	"required_env_vars" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"artifact_storage_key" text,
	"artifact_digest" text,
	"log_object_key" text,
	"duration_ms" bigint,
	"error_code" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_builds_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_project_builds_project_id" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "project_repositories" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "project_repositories_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"repository_key" text NOT NULL,
	"object_format" text DEFAULT 'sha256' NOT NULL,
	"default_branch" text DEFAULT 'main' NOT NULL,
	"status" text DEFAULT 'provisioning' NOT NULL,
	"last_synced_version_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_repositories_project_id_unique" UNIQUE("project_id"),
	CONSTRAINT "project_repositories_repository_key_unique" UNIQUE("repository_key")
);
--> statement-breakpoint
CREATE TABLE "project_version_assets" (
	"project_id" bigint NOT NULL,
	"version_id" bigint NOT NULL,
	"asset_id" bigint NOT NULL,
	"usage_kind" text NOT NULL,
	"is_required_for_runtime" boolean DEFAULT true NOT NULL,
	"app_path" text,
	CONSTRAINT "project_version_assets_project_id_version_id_asset_id_pk" PRIMARY KEY("project_id","version_id","asset_id")
);
--> statement-breakpoint
CREATE TABLE "project_versions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "project_versions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"version_number" bigint NOT NULL,
	"repository_id" bigint NOT NULL,
	"commit_oid" text NOT NULL,
	"git_ref" text NOT NULL,
	"operation_id" bigint,
	"candidate_id" bigint,
	"base_version_id" bigint,
	"previous_version_id" bigint,
	"restored_from_version_id" bigint,
	"acceptance_set_id" bigint,
	"runtime_manifest" jsonb NOT NULL,
	"summary" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_versions_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_project_versions_number" UNIQUE("project_id","version_number"),
	CONSTRAINT "uq_project_versions_project_id" UNIQUE("project_id","id"),
	CONSTRAINT "chk_project_versions_number_pos" CHECK ("project_versions"."version_number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "verification_results" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "verification_results_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"verification_run_id" bigint NOT NULL,
	"criterion_id" bigint NOT NULL,
	"outcome" text NOT NULL,
	"severity" text NOT NULL,
	"summary" text NOT NULL,
	"evidence_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"duration_ms" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_verification_results_run_crit" UNIQUE("verification_run_id","criterion_id")
);
--> statement-breakpoint
CREATE TABLE "verification_runs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "verification_runs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"candidate_id" bigint NOT NULL,
	"build_id" bigint NOT NULL,
	"acceptance_set_id" bigint NOT NULL,
	"sandbox_id" bigint,
	"execution_status" text DEFAULT 'queued' NOT NULL,
	"verdict" text DEFAULT 'pending' NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "verification_runs_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "chk_verification_runs_passed_completed" CHECK ("verification_runs"."verdict" <> 'passed' OR "verification_runs"."execution_status" = 'completed')
);
--> statement-breakpoint
CREATE TABLE "application_data_generations" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "application_data_generations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"environment_id" bigint NOT NULL,
	"generation_number" bigint NOT NULL,
	"parent_generation_id" bigint,
	"storage_key" text NOT NULL,
	"schema_version" text NOT NULL,
	"migration_manifest_digest" text,
	"status" text DEFAULT 'creating' NOT NULL,
	"has_accepted_writes" boolean DEFAULT false NOT NULL,
	"size_bytes" bigint,
	"retired_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "application_data_generations_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "uq_data_gen_env_number" UNIQUE("environment_id","generation_number"),
	CONSTRAINT "uq_data_gen_env_id" UNIQUE("environment_id","id"),
	CONSTRAINT "chk_data_gen_number_pos" CHECK ("application_data_generations"."generation_number" >= 1)
);
--> statement-breakpoint
CREATE TABLE "application_environments" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "application_environments_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'provisioning' NOT NULL,
	"active_version_id" bigint,
	"active_data_generation_id" bigint,
	"active_sandbox_id" bigint,
	"runtime_generation" bigint DEFAULT 1 NOT NULL,
	"uploads_storage_key" text,
	"switching_operation_id" bigint,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "application_environments_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "chk_app_env_runtime_gen_pos" CHECK ("application_environments"."runtime_generation" >= 1),
	CONSTRAINT "chk_app_env_switching_op" CHECK (("application_environments"."status" = 'switching') = ("application_environments"."switching_operation_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "application_migrations" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "application_migrations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"environment_id" bigint NOT NULL,
	"source_data_generation_id" bigint,
	"target_data_generation_id" bigint NOT NULL,
	"expected_version_id" bigint,
	"from_schema_version" text,
	"to_schema_version" text NOT NULL,
	"migration_digest" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"sandbox_id" bigint,
	"reconciled_at" timestamp with time zone,
	"error_code" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "application_migrations_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_app_migrations_target_digest" UNIQUE("target_data_generation_id","migration_digest")
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "audit_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"workspace_id" bigint,
	"project_id" bigint,
	"actor_user_id" bigint,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_ref" text,
	"outcome" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_events_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
CREATE TABLE "demo_sessions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "demo_sessions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"share_id" bigint NOT NULL,
	"version_id" bigint NOT NULL,
	"environment_id" bigint NOT NULL,
	"visitor_token_hash" text NOT NULL,
	"auto_login_suppressed" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_accessed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "demo_sessions_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "demo_sessions_environment_id_unique" UNIQUE("environment_id"),
	CONSTRAINT "demo_sessions_visitor_token_hash_unique" UNIQUE("visitor_token_hash")
);
--> statement-breakpoint
CREATE TABLE "event_archives" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "event_archives_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" bigint NOT NULL,
	"operation_id" bigint NOT NULL,
	"stream_kind" text NOT NULL,
	"sequence_from" bigint NOT NULL,
	"sequence_to" bigint NOT NULL,
	"record_count" integer NOT NULL,
	"format_version" integer DEFAULT 1 NOT NULL,
	"storage_key" text NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"status" text DEFAULT 'writing' NOT NULL,
	"verified_at" timestamp with time zone,
	"purged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_archives_storage_key_unique" UNIQUE("storage_key"),
	CONSTRAINT "chk_event_archives_seq_range" CHECK ("event_archives"."sequence_to" >= "event_archives"."sequence_from"),
	CONSTRAINT "chk_event_archives_record_count" CHECK ("event_archives"."record_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "outbox_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "outbox_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"event_id" text NOT NULL,
	"aggregate_type" text NOT NULL,
	"aggregate_id" bigint NOT NULL,
	"topic" text NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 20 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_events_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE TABLE "project_previews" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "project_previews_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint NOT NULL,
	"environment_id" bigint NOT NULL,
	"build_id" bigint NOT NULL,
	"version_id" bigint,
	"candidate_id" bigint,
	"sandbox_id" bigint,
	"kind" text NOT NULL,
	"subdomain_label" text NOT NULL,
	"runtime_generation" bigint NOT NULL,
	"status" text DEFAULT 'starting' NOT NULL,
	"internal_port" integer,
	"access_expires_at" timestamp with time zone,
	"last_accessed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_previews_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "project_previews_subdomain_label_unique" UNIQUE("subdomain_label")
);
--> statement-breakpoint
CREATE TABLE "sandboxes" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sandboxes_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"project_id" bigint,
	"operation_id" bigint,
	"environment_id" bigint,
	"purpose" text NOT NULL,
	"provider" text NOT NULL,
	"external_instance_id" text,
	"image_digest" text NOT NULL,
	"resource_limits" jsonb NOT NULL,
	"status" text DEFAULT 'provisioning' NOT NULL,
	"mounted_data_generation_id" bigint,
	"mount_mode" text DEFAULT 'none' NOT NULL,
	"runtime_generation" bigint,
	"idle_expires_at" timestamp with time zone,
	"hard_expires_at" timestamp with time zone,
	"last_reconciled_at" timestamp with time zone,
	"terminated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandboxes_public_id_unique" UNIQUE("public_id")
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_recovery_attempts" ADD CONSTRAINT "workspace_recovery_attempts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_recovery_attempts" ADD CONSTRAINT "workspace_recovery_attempts_old_recovery_code_id_workspace_recovery_codes_id_fk" FOREIGN KEY ("old_recovery_code_id") REFERENCES "public"."workspace_recovery_codes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_recovery_attempts" ADD CONSTRAINT "workspace_recovery_attempts_result_session_id_sessions_id_fk" FOREIGN KEY ("result_session_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_recovery_attempts" ADD CONSTRAINT "workspace_recovery_attempts_result_recovery_code_id_workspace_recovery_codes_id_fk" FOREIGN KEY ("result_recovery_code_id") REFERENCES "public"."workspace_recovery_codes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_recovery_codes" ADD CONSTRAINT "workspace_recovery_codes_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_recovery_codes" ADD CONSTRAINT "workspace_recovery_codes_issued_by_session_id_sessions_id_fk" FOREIGN KEY ("issued_by_session_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_redistribution_grants" ADD CONSTRAINT "asset_redistribution_grants_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_redistribution_grants" ADD CONSTRAINT "asset_redistribution_grants_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_redistribution_grants" ADD CONSTRAINT "asset_redistribution_grants_granted_by_user_id_users_id_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_uploaded_by_user_id_users_id_fk" FOREIGN KEY ("uploaded_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_origins" ADD CONSTRAINT "project_origins_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_origins" ADD CONSTRAINT "project_origins_source_project_id_projects_id_fk" FOREIGN KEY ("source_project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_origins" ADD CONSTRAINT "project_origins_source_share_id_project_shares_id_fk" FOREIGN KEY ("source_share_id") REFERENCES "public"."project_shares"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_remix_grants" ADD CONSTRAINT "project_remix_grants_granted_by_user_id_users_id_fk" FOREIGN KEY ("granted_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_remix_grants" ADD CONSTRAINT "fk_remix_grants_project_share" FOREIGN KEY ("project_id","share_id") REFERENCES "public"."project_shares"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_shares" ADD CONSTRAINT "project_shares_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_shares" ADD CONSTRAINT "project_shares_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acceptance_criteria" ADD CONSTRAINT "acceptance_criteria_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acceptance_criteria" ADD CONSTRAINT "acceptance_criteria_superseded_by_id_acceptance_criteria_id_fk" FOREIGN KEY ("superseded_by_id") REFERENCES "public"."acceptance_criteria"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acceptance_criteria" ADD CONSTRAINT "fk_acceptance_criteria_project_req" FOREIGN KEY ("project_id","requirement_id") REFERENCES "public"."project_requirements"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acceptance_set_items" ADD CONSTRAINT "acceptance_set_items_acceptance_set_id_acceptance_sets_id_fk" FOREIGN KEY ("acceptance_set_id") REFERENCES "public"."acceptance_sets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acceptance_set_items" ADD CONSTRAINT "acceptance_set_items_criterion_id_acceptance_criteria_id_fk" FOREIGN KEY ("criterion_id") REFERENCES "public"."acceptance_criteria"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "acceptance_sets" ADD CONSTRAINT "acceptance_sets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_assets" ADD CONSTRAINT "message_assets_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_assets" ADD CONSTRAINT "message_assets_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "fk_messages_project_conversation" FOREIGN KEY ("project_id","conversation_id") REFERENCES "public"."conversations"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_requirements" ADD CONSTRAINT "project_requirements_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_requirements" ADD CONSTRAINT "project_requirements_superseded_by_id_project_requirements_id_fk" FOREIGN KEY ("superseded_by_id") REFERENCES "public"."project_requirements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "fk_agent_runs_project_conv_msg" FOREIGN KEY ("project_id","conversation_id","input_message_id") REFERENCES "public"."messages"("project_id","conversation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_checkpoints" ADD CONSTRAINT "fk_op_checkpoints_project_op" FOREIGN KEY ("project_id","operation_id") REFERENCES "public"."project_operations"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_events" ADD CONSTRAINT "fk_op_events_project_op" FOREIGN KEY ("project_id","operation_id") REFERENCES "public"."project_operations"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_instructions" ADD CONSTRAINT "operation_instructions_interaction_id_operation_interactions_id_fk" FOREIGN KEY ("interaction_id") REFERENCES "public"."operation_interactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_instructions" ADD CONSTRAINT "fk_op_instructions_project_op" FOREIGN KEY ("project_id","operation_id") REFERENCES "public"."project_operations"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_instructions" ADD CONSTRAINT "fk_op_instructions_project_conv_msg" FOREIGN KEY ("project_id","conversation_id","message_id") REFERENCES "public"."messages"("project_id","conversation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_interactions" ADD CONSTRAINT "operation_interactions_answered_by_user_id_users_id_fk" FOREIGN KEY ("answered_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_interactions" ADD CONSTRAINT "fk_interactions_project_op" FOREIGN KEY ("project_id","operation_id") REFERENCES "public"."project_operations"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_operations" ADD CONSTRAINT "project_operations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_operations" ADD CONSTRAINT "project_operations_initiated_by_user_id_users_id_fk" FOREIGN KEY ("initiated_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_operations" ADD CONSTRAINT "fk_project_operations_retry_of" FOREIGN KEY ("project_id","retry_of_operation_id") REFERENCES "public"."project_operations"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_restores" ADD CONSTRAINT "project_restores_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_executions" ADD CONSTRAINT "fk_agent_executions_run_task" FOREIGN KEY ("run_id","task_id") REFERENCES "public"."agent_tasks"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_steps" ADD CONSTRAINT "agent_steps_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_steps" ADD CONSTRAINT "agent_steps_task_id_agent_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_steps" ADD CONSTRAINT "agent_steps_execution_id_agent_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."agent_executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_task_dependencies" ADD CONSTRAINT "fk_task_deps_task" FOREIGN KEY ("run_id","task_id") REFERENCES "public"."agent_tasks"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_task_dependencies" ADD CONSTRAINT "fk_task_deps_depends_on" FOREIGN KEY ("run_id","depends_on_task_id") REFERENCES "public"."agent_tasks"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_run_id_agent_runs_operation_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("operation_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tool_calls" ADD CONSTRAINT "agent_tool_calls_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tool_calls" ADD CONSTRAINT "agent_tool_calls_task_id_agent_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tool_calls" ADD CONSTRAINT "agent_tool_calls_execution_id_agent_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."agent_executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tool_calls" ADD CONSTRAINT "agent_tool_calls_step_id_agent_steps_id_fk" FOREIGN KEY ("step_id") REFERENCES "public"."agent_steps"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_context_checkpoints" ADD CONSTRAINT "agent_context_checkpoints_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_context_checkpoints" ADD CONSTRAINT "agent_context_checkpoints_execution_id_agent_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."agent_executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_context_checkpoints" ADD CONSTRAINT "agent_context_checkpoints_from_epoch_id_agent_context_epochs_id_fk" FOREIGN KEY ("from_epoch_id") REFERENCES "public"."agent_context_epochs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_context_checkpoints" ADD CONSTRAINT "agent_context_checkpoints_to_epoch_id_agent_context_epochs_id_fk" FOREIGN KEY ("to_epoch_id") REFERENCES "public"."agent_context_epochs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_context_epochs" ADD CONSTRAINT "agent_context_epochs_run_id_agent_runs_operation_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("operation_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_context_epochs" ADD CONSTRAINT "agent_context_epochs_execution_id_agent_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."agent_executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_execution_id_agent_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."agent_executions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_epoch_id_agent_context_epochs_id_fk" FOREIGN KEY ("epoch_id") REFERENCES "public"."agent_context_epochs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_dependencies" ADD CONSTRAINT "artifact_dependencies_artifact_id_artifacts_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "public"."artifacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifact_dependencies" ADD CONSTRAINT "artifact_dependencies_depends_on_artifact_id_artifacts_id_fk" FOREIGN KEY ("depends_on_artifact_id") REFERENCES "public"."artifacts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_source_operation_id_project_operations_id_fk" FOREIGN KEY ("source_operation_id") REFERENCES "public"."project_operations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_source_execution_id_agent_executions_id_fk" FOREIGN KEY ("source_execution_id") REFERENCES "public"."agent_executions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_summaries" ADD CONSTRAINT "fk_conv_summaries_project_conv" FOREIGN KEY ("project_id","conversation_id") REFERENCES "public"."conversations"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_requests" ADD CONSTRAINT "model_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_requests" ADD CONSTRAINT "model_requests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_requests" ADD CONSTRAINT "model_requests_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_requests" ADD CONSTRAINT "model_requests_task_id_agent_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."agent_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_requests" ADD CONSTRAINT "model_requests_execution_id_agent_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."agent_executions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_requests" ADD CONSTRAINT "model_requests_epoch_id_agent_context_epochs_id_fk" FOREIGN KEY ("epoch_id") REFERENCES "public"."agent_context_epochs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_usage_summaries" ADD CONSTRAINT "operation_usage_summaries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_usage_summaries" ADD CONSTRAINT "operation_usage_summaries_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_usage_summaries" ADD CONSTRAINT "operation_usage_summaries_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_memories" ADD CONSTRAINT "project_memories_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_memories" ADD CONSTRAINT "project_memories_superseded_by_id_project_memories_id_fk" FOREIGN KEY ("superseded_by_id") REFERENCES "public"."project_memories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_reservations" ADD CONSTRAINT "usage_reservations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_reservations" ADD CONSTRAINT "usage_reservations_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_reservations" ADD CONSTRAINT "usage_reservations_execution_id_agent_executions_id_fk" FOREIGN KEY ("execution_id") REFERENCES "public"."agent_executions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_reservations" ADD CONSTRAINT "usage_reservations_model_request_id_model_requests_id_fk" FOREIGN KEY ("model_request_id") REFERENCES "public"."model_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_candidates" ADD CONSTRAINT "delivery_candidates_repository_id_project_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."project_repositories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_candidates" ADD CONSTRAINT "delivery_candidates_impact_assessment_artifact_id_artifacts_id_fk" FOREIGN KEY ("impact_assessment_artifact_id") REFERENCES "public"."artifacts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_candidates" ADD CONSTRAINT "fk_delivery_candidates_project_op" FOREIGN KEY ("project_id","operation_id") REFERENCES "public"."project_operations"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_candidates" ADD CONSTRAINT "fk_delivery_candidates_project_build" FOREIGN KEY ("project_id","build_id") REFERENCES "public"."project_builds"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_candidates" ADD CONSTRAINT "fk_delivery_candidates_project_acc_set" FOREIGN KEY ("project_id","acceptance_set_id") REFERENCES "public"."acceptance_sets"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_builds" ADD CONSTRAINT "project_builds_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_builds" ADD CONSTRAINT "project_builds_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_builds" ADD CONSTRAINT "project_builds_repository_id_project_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."project_repositories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_repositories" ADD CONSTRAINT "project_repositories_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_version_assets" ADD CONSTRAINT "project_version_assets_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_version_assets" ADD CONSTRAINT "fk_version_assets_project_ver" FOREIGN KEY ("project_id","version_id") REFERENCES "public"."project_versions"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_versions" ADD CONSTRAINT "project_versions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_versions" ADD CONSTRAINT "project_versions_repository_id_project_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."project_repositories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_versions" ADD CONSTRAINT "fk_project_versions_project_op" FOREIGN KEY ("project_id","operation_id") REFERENCES "public"."project_operations"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_versions" ADD CONSTRAINT "fk_project_versions_project_candidate" FOREIGN KEY ("project_id","candidate_id") REFERENCES "public"."delivery_candidates"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_versions" ADD CONSTRAINT "fk_project_versions_base_ver" FOREIGN KEY ("project_id","base_version_id") REFERENCES "public"."project_versions"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_versions" ADD CONSTRAINT "fk_project_versions_prev_ver" FOREIGN KEY ("project_id","previous_version_id") REFERENCES "public"."project_versions"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_versions" ADD CONSTRAINT "fk_project_versions_restored_ver" FOREIGN KEY ("project_id","restored_from_version_id") REFERENCES "public"."project_versions"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_versions" ADD CONSTRAINT "fk_project_versions_acc_set" FOREIGN KEY ("project_id","acceptance_set_id") REFERENCES "public"."acceptance_sets"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_results" ADD CONSTRAINT "verification_results_verification_run_id_verification_runs_id_fk" FOREIGN KEY ("verification_run_id") REFERENCES "public"."verification_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_results" ADD CONSTRAINT "verification_results_criterion_id_acceptance_criteria_id_fk" FOREIGN KEY ("criterion_id") REFERENCES "public"."acceptance_criteria"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_runs" ADD CONSTRAINT "fk_verification_runs_project_op" FOREIGN KEY ("project_id","operation_id") REFERENCES "public"."project_operations"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_runs" ADD CONSTRAINT "fk_verification_runs_project_cand" FOREIGN KEY ("project_id","candidate_id") REFERENCES "public"."delivery_candidates"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_runs" ADD CONSTRAINT "fk_verification_runs_project_build" FOREIGN KEY ("project_id","build_id") REFERENCES "public"."project_builds"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_runs" ADD CONSTRAINT "fk_verification_runs_project_acc" FOREIGN KEY ("project_id","acceptance_set_id") REFERENCES "public"."acceptance_sets"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_data_generations" ADD CONSTRAINT "application_data_generations_environment_id_application_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."application_environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_data_generations" ADD CONSTRAINT "application_data_generations_parent_generation_id_application_data_generations_id_fk" FOREIGN KEY ("parent_generation_id") REFERENCES "public"."application_data_generations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_environments" ADD CONSTRAINT "application_environments_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_environments" ADD CONSTRAINT "application_environments_switching_operation_id_project_operations_id_fk" FOREIGN KEY ("switching_operation_id") REFERENCES "public"."project_operations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_environments" ADD CONSTRAINT "fk_app_env_project_active_ver" FOREIGN KEY ("project_id","active_version_id") REFERENCES "public"."project_versions"("project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_migrations" ADD CONSTRAINT "application_migrations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_migrations" ADD CONSTRAINT "application_migrations_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_migrations" ADD CONSTRAINT "application_migrations_environment_id_application_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."application_environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_migrations" ADD CONSTRAINT "application_migrations_source_data_generation_id_application_data_generations_id_fk" FOREIGN KEY ("source_data_generation_id") REFERENCES "public"."application_data_generations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_migrations" ADD CONSTRAINT "application_migrations_target_data_generation_id_application_data_generations_id_fk" FOREIGN KEY ("target_data_generation_id") REFERENCES "public"."application_data_generations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "application_migrations" ADD CONSTRAINT "application_migrations_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demo_sessions" ADD CONSTRAINT "demo_sessions_environment_id_application_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."application_environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demo_sessions" ADD CONSTRAINT "fk_demo_sessions_project_share" FOREIGN KEY ("project_id","share_id") REFERENCES "public"."project_shares"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "demo_sessions" ADD CONSTRAINT "fk_demo_sessions_project_ver" FOREIGN KEY ("project_id","version_id") REFERENCES "public"."project_versions"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_archives" ADD CONSTRAINT "event_archives_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_archives" ADD CONSTRAINT "event_archives_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_previews" ADD CONSTRAINT "project_previews_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_previews" ADD CONSTRAINT "project_previews_environment_id_application_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."application_environments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_previews" ADD CONSTRAINT "project_previews_build_id_project_builds_id_fk" FOREIGN KEY ("build_id") REFERENCES "public"."project_builds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_previews" ADD CONSTRAINT "project_previews_candidate_id_delivery_candidates_id_fk" FOREIGN KEY ("candidate_id") REFERENCES "public"."delivery_candidates"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_previews" ADD CONSTRAINT "project_previews_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_operation_id_project_operations_id_fk" FOREIGN KEY ("operation_id") REFERENCES "public"."project_operations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_environment_id_application_environments_id_fk" FOREIGN KEY ("environment_id") REFERENCES "public"."application_environments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_mounted_data_generation_id_application_data_generations_id_fk" FOREIGN KEY ("mounted_data_generation_id") REFERENCES "public"."application_data_generations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_sessions_user_active_expires" ON "sessions" USING btree ("user_id","expires_at" DESC NULLS LAST) WHERE "sessions"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_workspace_members_user" ON "workspace_members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_recovery_attempts_pending_code" ON "workspace_recovery_attempts" USING btree ("old_recovery_code_id") WHERE "workspace_recovery_attempts"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "idx_recovery_attempts_encrypted_expires" ON "workspace_recovery_attempts" USING btree ("expires_at") WHERE "workspace_recovery_attempts"."encrypted_result_session_token" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_recovery_codes_active_ws" ON "workspace_recovery_codes" USING btree ("workspace_id") WHERE "workspace_recovery_codes"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_workspaces_personal_owner" ON "workspaces" USING btree ("owner_user_id") WHERE "workspaces"."kind" = 'personal';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_asset_redistribution_active" ON "asset_redistribution_grants" USING btree ("project_id","asset_id") WHERE "asset_redistribution_grants"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_assets_workspace_created" ON "assets" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_assets_project_status" ON "assets" USING btree ("project_id","status");--> statement-breakpoint
CREATE INDEX "idx_idempotency_expires" ON "idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_remix_grants_active" ON "project_remix_grants" USING btree ("share_id","version_id") WHERE "project_remix_grants"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_shares_unrevoked" ON "project_shares" USING btree ("project_id") WHERE "project_shares"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_projects_home_active" ON "projects" USING btree ("workspace_id","last_activity_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "projects"."status" = 'active' AND "projects"."archived_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_projects_archived_active" ON "projects" USING btree ("workspace_id","archived_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "projects"."status" = 'active' AND "projects"."archived_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_projects_trashed_purge" ON "projects" USING btree ("purge_after","id") WHERE "projects"."status" = 'trashed';--> statement-breakpoint
CREATE INDEX "idx_acceptance_criteria_status" ON "acceptance_criteria" USING btree ("project_id","status");--> statement-breakpoint
CREATE INDEX "idx_conversations_project_activity" ON "conversations" USING btree ("project_id","last_message_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_message_assets_asset" ON "message_assets" USING btree ("asset_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_messages_client_id" ON "messages" USING btree ("conversation_id","client_message_id") WHERE "messages"."client_message_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_project_requirements_status" ON "project_requirements" USING btree ("project_id","status");--> statement-breakpoint
CREATE INDEX "idx_op_checkpoints_active" ON "operation_checkpoints" USING btree ("operation_id","created_at" DESC NULLS LAST) WHERE "operation_checkpoints"."is_active" = true;--> statement-breakpoint
CREATE INDEX "idx_operation_events_visibility_seq" ON "operation_events" USING btree ("operation_id","visibility","sequence");--> statement-breakpoint
CREATE INDEX "idx_op_instructions_unresolved" ON "operation_instructions" USING btree ("operation_id","created_at") WHERE "operation_instructions"."status" IN ('pending', 'evaluating', 'awaiting_confirmation');--> statement-breakpoint
CREATE UNIQUE INDEX "uq_interactions_pending_op" ON "operation_interactions" USING btree ("operation_id") WHERE "operation_interactions"."blocking_scope" = 'operation' AND "operation_interactions"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_interactions_pending_task" ON "operation_interactions" USING btree ("task_id") WHERE "operation_interactions"."blocking_scope" = 'task' AND "operation_interactions"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_operations_active_writer" ON "project_operations" USING btree ("project_id") WHERE "project_operations"."kind" IN ('build', 'restore') AND "project_operations"."finished_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_project_operations_history" ON "project_operations" USING btree ("project_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_operations_detail_purge" ON "project_operations" USING btree ("finished_at","id") WHERE "project_operations"."finished_at" IS NOT NULL AND "project_operations"."detail_purged_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_agent_executions_live_task" ON "agent_executions" USING btree ("task_id") WHERE "agent_executions"."status" IN ('created', 'running');--> statement-breakpoint
CREATE INDEX "idx_agent_executions_running_lease" ON "agent_executions" USING btree ("lease_expires_at") WHERE "agent_executions"."status" = 'running';--> statement-breakpoint
CREATE INDEX "idx_agent_tasks_run_status" ON "agent_tasks" USING btree ("run_id","status");--> statement-breakpoint
CREATE INDEX "idx_agent_tasks_project_status" ON "agent_tasks" USING btree ("project_id","status");--> statement-breakpoint
CREATE INDEX "idx_agent_tool_calls_unknown" ON "agent_tool_calls" USING btree ("operation_id","status") WHERE "agent_tool_calls"."status" = 'unknown';--> statement-breakpoint
CREATE INDEX "idx_agent_messages_operation" ON "agent_messages" USING btree ("operation_id");--> statement-breakpoint
CREATE INDEX "idx_conv_summaries_seq" ON "conversation_summaries" USING btree ("conversation_id","covered_through_message_seq" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_model_requests_op_created" ON "model_requests" USING btree ("operation_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_model_requests_ws_created" ON "model_requests" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_model_requests_provider_model" ON "model_requests" USING btree ("provider","model_name","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_op_usage_summaries_ws_finished" ON "operation_usage_summaries" USING btree ("workspace_id","finished_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_op_usage_summaries_project" ON "operation_usage_summaries" USING btree ("project_id") WHERE "operation_usage_summaries"."project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_project_memories_status_ver" ON "project_memories" USING btree ("project_id","status","version_id");--> statement-breakpoint
CREATE INDEX "idx_usage_reservations_open" ON "usage_reservations" USING btree ("operation_id","status") WHERE "usage_reservations"."status" IN ('reserved', 'pending_reconciliation');--> statement-breakpoint
CREATE INDEX "idx_delivery_candidates_op_created" ON "delivery_candidates" USING btree ("operation_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "uq_versions_operation" ON "project_versions" USING btree ("operation_id") WHERE "project_versions"."operation_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_versions_candidate" ON "project_versions" USING btree ("candidate_id") WHERE "project_versions"."candidate_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_data_gen_retired_failed" ON "application_data_generations" USING btree ("status","retired_at") WHERE "application_data_generations"."status" IN ('retired', 'failed');--> statement-breakpoint
CREATE UNIQUE INDEX "uq_app_env_owner_preview" ON "application_environments" USING btree ("project_id") WHERE "application_environments"."kind" = 'owner_preview' AND "application_environments"."status" <> 'deleted';--> statement-breakpoint
CREATE INDEX "idx_audit_events_ws_created" ON "audit_events" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_audit_events_project_created" ON "audit_events" USING btree ("project_id","created_at" DESC NULLS LAST) WHERE "audit_events"."project_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_audit_events_action_created" ON "audit_events" USING btree ("action","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_demo_sessions_active_idle" ON "demo_sessions" USING btree ("last_accessed_at","id") WHERE "demo_sessions"."status" = 'active';--> statement-breakpoint
CREATE INDEX "idx_outbox_events_poll" ON "outbox_events" USING btree ("next_attempt_at","id") WHERE "outbox_events"."status" IN ('pending', 'publishing');--> statement-breakpoint
CREATE INDEX "idx_project_previews_env_status" ON "project_previews" USING btree ("environment_id","status");--> statement-breakpoint
CREATE INDEX "idx_project_previews_project_kind_status" ON "project_previews" USING btree ("project_id","kind","status");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_sandboxes_exclusive_data_writer" ON "sandboxes" USING btree ("mounted_data_generation_id") WHERE "sandboxes"."mounted_data_generation_id" IS NOT NULL AND "sandboxes"."mount_mode" = 'read_write' AND "sandboxes"."status" IN ('provisioning', 'ready', 'running', 'stopping');--> statement-breakpoint
CREATE UNIQUE INDEX "uq_sandboxes_provider_ext" ON "sandboxes" USING btree ("provider","external_instance_id") WHERE "sandboxes"."external_instance_id" IS NOT NULL;