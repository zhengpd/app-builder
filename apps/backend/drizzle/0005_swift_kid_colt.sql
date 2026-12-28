CREATE TABLE "media_generation_jobs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "media_generation_jobs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"public_id" text NOT NULL,
	"workspace_id" bigint NOT NULL,
	"project_id" bigint NOT NULL,
	"conversation_id" bigint NOT NULL,
	"created_by_user_id" bigint NOT NULL,
	"message_id" bigint NOT NULL,
	"logical_key" text NOT NULL,
	"revision" integer NOT NULL,
	"parent_job_id" bigint,
	"media_kind" text DEFAULT 'video' NOT NULL,
	"prompt" text NOT NULL,
	"first_frame_asset_id" bigint,
	"duration_sec" integer NOT NULL,
	"resolution" text NOT NULL,
	"aspect_ratio" text NOT NULL,
	"output_format" text DEFAULT 'mp4' NOT NULL,
	"generate_audio" boolean DEFAULT false NOT NULL,
	"request_options_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"provider" text NOT NULL,
	"model_name" text NOT NULL,
	"provider_task_id" text,
	"poll_attempts" integer DEFAULT 0 NOT NULL,
	"next_poll_at" timestamp with time zone,
	"error_code" text,
	"error_message" text,
	"result_asset_id" bigint,
	"poster_asset_id" bigint,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"submitted_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_generation_jobs_public_id_unique" UNIQUE("public_id"),
	CONSTRAINT "uq_media_jobs_project_key_rev" UNIQUE("project_id","logical_key","revision"),
	CONSTRAINT "uq_media_jobs_project_idempotency" UNIQUE("project_id","idempotency_key"),
	CONSTRAINT "chk_media_jobs_revision_pos" CHECK ("media_generation_jobs"."revision" >= 1),
	CONSTRAINT "chk_media_jobs_duration_pos" CHECK ("media_generation_jobs"."duration_sec" > 0),
	CONSTRAINT "chk_media_jobs_poll_attempts_nonneg" CHECK ("media_generation_jobs"."poll_attempts" >= 0),
	CONSTRAINT "chk_media_jobs_terminal_finished" CHECK (("media_generation_jobs"."finished_at" IS NOT NULL) = ("media_generation_jobs"."status" IN ('ready', 'failed', 'cancelled')))
);
--> statement-breakpoint
ALTER TABLE "model_requests" ALTER COLUMN "operation_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_reservations" ALTER COLUMN "operation_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "model_requests" ADD COLUMN "media_job_id" bigint;--> statement-breakpoint
ALTER TABLE "operation_usage_summaries" ADD COLUMN "media_job_id" bigint;--> statement-breakpoint
ALTER TABLE "usage_reservations" ADD COLUMN "media_job_id" bigint;--> statement-breakpoint
ALTER TABLE "media_generation_jobs" ADD CONSTRAINT "media_generation_jobs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_generation_jobs" ADD CONSTRAINT "media_generation_jobs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_generation_jobs" ADD CONSTRAINT "media_generation_jobs_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_generation_jobs" ADD CONSTRAINT "media_generation_jobs_parent_job_id_media_generation_jobs_id_fk" FOREIGN KEY ("parent_job_id") REFERENCES "public"."media_generation_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_generation_jobs" ADD CONSTRAINT "media_generation_jobs_first_frame_asset_id_assets_id_fk" FOREIGN KEY ("first_frame_asset_id") REFERENCES "public"."assets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_generation_jobs" ADD CONSTRAINT "media_generation_jobs_result_asset_id_assets_id_fk" FOREIGN KEY ("result_asset_id") REFERENCES "public"."assets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_generation_jobs" ADD CONSTRAINT "media_generation_jobs_poster_asset_id_assets_id_fk" FOREIGN KEY ("poster_asset_id") REFERENCES "public"."assets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_generation_jobs" ADD CONSTRAINT "fk_media_jobs_project_conversation" FOREIGN KEY ("project_id","conversation_id") REFERENCES "public"."conversations"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_generation_jobs" ADD CONSTRAINT "fk_media_jobs_project_conv_message" FOREIGN KEY ("project_id","conversation_id","message_id") REFERENCES "public"."messages"("project_id","conversation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_media_jobs_provider_task" ON "media_generation_jobs" USING btree ("provider","provider_task_id") WHERE "media_generation_jobs"."provider_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_media_jobs_ws_active" ON "media_generation_jobs" USING btree ("workspace_id","status") WHERE "media_generation_jobs"."finished_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_media_jobs_project_created" ON "media_generation_jobs" USING btree ("project_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_media_jobs_poll_due" ON "media_generation_jobs" USING btree ("status","next_poll_at") WHERE "media_generation_jobs"."status" IN ('queued', 'generating', 'cancelling');--> statement-breakpoint
ALTER TABLE "model_requests" ADD CONSTRAINT "model_requests_media_job_id_media_generation_jobs_id_fk" FOREIGN KEY ("media_job_id") REFERENCES "public"."media_generation_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operation_usage_summaries" ADD CONSTRAINT "operation_usage_summaries_media_job_id_media_generation_jobs_id_fk" FOREIGN KEY ("media_job_id") REFERENCES "public"."media_generation_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_reservations" ADD CONSTRAINT "usage_reservations_media_job_id_media_generation_jobs_id_fk" FOREIGN KEY ("media_job_id") REFERENCES "public"."media_generation_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_model_requests_media_job" ON "model_requests" USING btree ("media_job_id","created_at") WHERE "model_requests"."media_job_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_usage_reservations_media_open" ON "usage_reservations" USING btree ("media_job_id","status") WHERE "usage_reservations"."media_job_id" IS NOT NULL AND "usage_reservations"."status" IN ('reserved', 'pending_reconciliation');--> statement-breakpoint
ALTER TABLE "operation_usage_summaries" ADD CONSTRAINT "operation_usage_summaries_media_job_id_unique" UNIQUE("media_job_id");--> statement-breakpoint
ALTER TABLE "model_requests" ADD CONSTRAINT "chk_model_requests_owner" CHECK ("model_requests"."operation_id" IS NOT NULL OR "model_requests"."media_job_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "usage_reservations" ADD CONSTRAINT "chk_usage_reservations_owner" CHECK ("usage_reservations"."operation_id" IS NOT NULL OR "usage_reservations"."media_job_id" IS NOT NULL);