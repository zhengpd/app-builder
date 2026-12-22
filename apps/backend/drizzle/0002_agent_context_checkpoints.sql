ALTER TABLE "project_operations" ADD COLUMN "worker_id" text;--> statement-breakpoint
ALTER TABLE "project_operations" ADD COLUMN "worker_lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "turn_index" integer;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "tool_batch_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_context_checkpoint_from_epoch" ON "agent_context_checkpoints" USING btree ("from_epoch_id") WHERE "agent_context_checkpoints"."to_epoch_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_context_checkpoint_execution_created" ON "agent_context_checkpoints" USING btree ("execution_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "uq_context_epochs_active_execution" ON "agent_context_epochs" USING btree ("execution_id") WHERE "agent_context_epochs"."status" = 'active';