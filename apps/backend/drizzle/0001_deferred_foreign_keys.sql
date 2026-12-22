-- Post-table and bidirectional circular foreign keys per spec/code/schema/README.md.
-- The 5 bidirectional pairs use DEFERRABLE INITIALLY DEFERRED so short transactions
-- can insert mutually referencing rows atomically.

ALTER TABLE "projects"
    ADD CONSTRAINT "fk_projects_current_version"
    FOREIGN KEY ("id", "current_version_id")
    REFERENCES "public"."project_versions"("project_id", "id")
    DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE "agent_tasks"
    ADD CONSTRAINT "fk_agent_tasks_current_execution"
    FOREIGN KEY ("current_execution_id")
    REFERENCES "public"."agent_executions"("id")
    DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE "application_environments"
    ADD CONSTRAINT "fk_app_env_active_data_generation"
    FOREIGN KEY ("id", "active_data_generation_id")
    REFERENCES "public"."application_data_generations"("environment_id", "id")
    DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE "application_environments"
    ADD CONSTRAINT "fk_app_env_active_sandbox"
    FOREIGN KEY ("active_sandbox_id")
    REFERENCES "public"."sandboxes"("id")
    ON DELETE SET NULL
    DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE "delivery_candidates"
    ADD CONSTRAINT "fk_delivery_candidates_latest_verification_run"
    FOREIGN KEY ("latest_verification_run_id")
    REFERENCES "public"."verification_runs"("id")
    DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE "delivery_candidates"
    ADD CONSTRAINT "fk_delivery_candidates_committed_version"
    FOREIGN KEY ("project_id", "committed_version_id")
    REFERENCES "public"."project_versions"("project_id", "id")
    DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
-- Cross-domain post-table foreign keys
ALTER TABLE "projects"
    ADD CONSTRAINT "fk_projects_thumbnail_asset"
    FOREIGN KEY ("thumbnail_asset_id")
    REFERENCES "public"."assets"("id")
    ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "project_origins"
    ADD CONSTRAINT "fk_project_origins_source_version"
    FOREIGN KEY ("source_version_id")
    REFERENCES "public"."project_versions"("id")
    ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "project_remix_grants"
    ADD CONSTRAINT "fk_project_remix_grants_project_version"
    FOREIGN KEY ("project_id", "version_id")
    REFERENCES "public"."project_versions"("project_id", "id");
--> statement-breakpoint
ALTER TABLE "messages"
    ADD CONSTRAINT "fk_messages_operation"
    FOREIGN KEY ("operation_id")
    REFERENCES "public"."project_operations"("id")
    ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "project_requirements"
    ADD CONSTRAINT "fk_project_requirements_operation"
    FOREIGN KEY ("introduced_in_operation_id")
    REFERENCES "public"."project_operations"("id")
    ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "acceptance_sets"
    ADD CONSTRAINT "fk_acceptance_sets_operation"
    FOREIGN KEY ("created_by_operation_id")
    REFERENCES "public"."project_operations"("id")
    ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "project_operations"
    ADD CONSTRAINT "fk_project_operations_base_version"
    FOREIGN KEY ("project_id", "base_version_id")
    REFERENCES "public"."project_versions"("project_id", "id");
--> statement-breakpoint
ALTER TABLE "project_operations"
    ADD CONSTRAINT "fk_project_operations_expected_current_version"
    FOREIGN KEY ("project_id", "expected_current_version_id")
    REFERENCES "public"."project_versions"("project_id", "id");
--> statement-breakpoint
ALTER TABLE "agent_runs"
    ADD CONSTRAINT "fk_agent_runs_approved_plan_artifact"
    FOREIGN KEY ("approved_plan_artifact_id")
    REFERENCES "public"."artifacts"("id");
--> statement-breakpoint
ALTER TABLE "project_restores"
    ADD CONSTRAINT "fk_project_restores_source_version"
    FOREIGN KEY ("project_id", "source_version_id")
    REFERENCES "public"."project_versions"("project_id", "id");
--> statement-breakpoint
ALTER TABLE "project_restores"
    ADD CONSTRAINT "fk_project_restores_compatibility_report"
    FOREIGN KEY ("compatibility_report_id")
    REFERENCES "public"."artifacts"("id");
--> statement-breakpoint
ALTER TABLE "operation_interactions"
    ADD CONSTRAINT "fk_operation_interactions_task"
    FOREIGN KEY ("task_id")
    REFERENCES "public"."agent_tasks"("id")
    ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "operation_instructions"
    ADD CONSTRAINT "fk_operation_instructions_interrupted_execution"
    FOREIGN KEY ("interrupted_execution_id")
    REFERENCES "public"."agent_executions"("id")
    ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "operation_events"
    ADD CONSTRAINT "fk_operation_events_task"
    FOREIGN KEY ("task_id")
    REFERENCES "public"."agent_tasks"("id")
    ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "operation_events"
    ADD CONSTRAINT "fk_operation_events_execution"
    FOREIGN KEY ("execution_id")
    REFERENCES "public"."agent_executions"("id")
    ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "agent_tasks"
    ADD CONSTRAINT "fk_agent_tasks_output_artifact"
    FOREIGN KEY ("output_artifact_id")
    REFERENCES "public"."artifacts"("id");
--> statement-breakpoint
ALTER TABLE "agent_executions"
    ADD CONSTRAINT "fk_agent_executions_sandbox"
    FOREIGN KEY ("sandbox_id")
    REFERENCES "public"."sandboxes"("id")
    ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "agent_executions"
    ADD CONSTRAINT "fk_agent_executions_result_artifact"
    FOREIGN KEY ("result_artifact_id")
    REFERENCES "public"."artifacts"("id");
--> statement-breakpoint
ALTER TABLE "agent_steps"
    ADD CONSTRAINT "fk_agent_steps_artifact"
    FOREIGN KEY ("artifact_id")
    REFERENCES "public"."artifacts"("id");
--> statement-breakpoint
ALTER TABLE "project_memories"
    ADD CONSTRAINT "fk_project_memories_project_version"
    FOREIGN KEY ("project_id", "version_id")
    REFERENCES "public"."project_versions"("project_id", "id");
--> statement-breakpoint
ALTER TABLE "verification_runs"
    ADD CONSTRAINT "fk_verification_runs_sandbox"
    FOREIGN KEY ("sandbox_id")
    REFERENCES "public"."sandboxes"("id")
    ON DELETE SET NULL;
