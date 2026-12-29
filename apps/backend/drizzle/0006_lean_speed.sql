ALTER TABLE "model_requests" DROP CONSTRAINT "chk_model_requests_owner";--> statement-breakpoint
ALTER TABLE "usage_reservations" DROP CONSTRAINT "chk_usage_reservations_owner";--> statement-breakpoint
ALTER TABLE "model_requests" ADD COLUMN "background_job_key" text;--> statement-breakpoint
ALTER TABLE "operation_usage_summaries" ADD COLUMN "background_job_key" text;--> statement-breakpoint
ALTER TABLE "project_memories" ADD COLUMN "dedupe_key" text;--> statement-breakpoint
ALTER TABLE "usage_reservations" ADD COLUMN "background_job_key" text;--> statement-breakpoint
CREATE INDEX "idx_model_requests_bg_job" ON "model_requests" USING btree ("background_job_key","created_at") WHERE "model_requests"."background_job_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_memories_dedupe" ON "project_memories" USING btree ("project_id","dedupe_key") WHERE "project_memories"."dedupe_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_usage_reservations_bg_open" ON "usage_reservations" USING btree ("background_job_key","status") WHERE "usage_reservations"."background_job_key" IS NOT NULL AND "usage_reservations"."status" IN ('reserved', 'pending_reconciliation');--> statement-breakpoint
ALTER TABLE "operation_usage_summaries" ADD CONSTRAINT "operation_usage_summaries_background_job_key_unique" UNIQUE("background_job_key");--> statement-breakpoint
ALTER TABLE "model_requests" ADD CONSTRAINT "chk_model_requests_owner" CHECK ("model_requests"."operation_id" IS NOT NULL OR "model_requests"."media_job_id" IS NOT NULL OR "model_requests"."background_job_key" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "usage_reservations" ADD CONSTRAINT "chk_usage_reservations_owner" CHECK ("usage_reservations"."operation_id" IS NOT NULL OR "usage_reservations"."media_job_id" IS NOT NULL OR "usage_reservations"."background_job_key" IS NOT NULL);