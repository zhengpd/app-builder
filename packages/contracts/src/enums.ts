import { z } from "zod";

export const supportedLocales = ["zh-CN", "en-US"] as const;
export const localeSchema = z.enum(supportedLocales);
export type SupportedLocale = z.infer<typeof localeSchema>;

export const projectStatuses = ["active", "trashed", "purging"] as const;
export const projectStatusSchema = z.enum(projectStatuses);
export type ProjectStatus = z.infer<typeof projectStatusSchema>;

export const projectViews = ["home", "archived", "trashed"] as const;
export const projectViewSchema = z.enum(projectViews);
export type ProjectView = z.infer<typeof projectViewSchema>;

export const operationKinds = ["plan", "build", "restore"] as const;
export const operationKindSchema = z.enum(operationKinds);
export type OperationKind = z.infer<typeof operationKindSchema>;

export const submitModes = ["plan", "build"] as const;
export const submitModeSchema = z.enum(submitModes);
export type SubmitMode = z.infer<typeof submitModeSchema>;

export const operationStatuses = [
    "queued",
    "preparing",
    "running",
    "waiting_for_user",
    "pausing",
    "paused",
    "cancelling",
    "succeeded",
    "failed",
    "cancelled",
] as const;
export const operationStatusSchema = z.enum(operationStatuses);
export type OperationStatus = z.infer<typeof operationStatusSchema>;

export const operationPhases = [
    "analyzing",
    "planning",
    "designing",
    "implementing",
    "building",
    "verifying",
    "repairing",
    "delivering",
] as const;
export const operationPhaseSchema = z.enum(operationPhases);
export type OperationPhase = z.infer<typeof operationPhaseSchema>;

export const instructionDeliveryModes = ["steer", "append_at_safe_point"] as const;
export const instructionDeliveryModeSchema = z.enum(instructionDeliveryModes);
export type InstructionDeliveryMode = z.infer<typeof instructionDeliveryModeSchema>;

export const instructionStatuses = [
    "pending",
    "evaluating",
    "merged",
    "awaiting_confirmation",
    "rejected",
    "deferred_after_commit",
    "cancelled",
] as const;
export const instructionStatusSchema = z.enum(instructionStatuses);
export type InstructionStatus = z.infer<typeof instructionStatusSchema>;

export const scopeDecisions = ["in_scope", "out_of_scope"] as const;
export const scopeDecisionSchema = z.enum(scopeDecisions);
export type ScopeDecision = z.infer<typeof scopeDecisionSchema>;

export const recoveryAttemptStatuses = [
    "pending",
    "completed",
    "aborted",
    "expired",
    "superseded",
] as const;
export const recoveryAttemptStatusSchema = z.enum(recoveryAttemptStatuses);

export const assetSources = [
    "user_upload",
    "preview_screenshot",
    "verification_evidence",
    "generated_asset",
    "remix_copy",
] as const;
export const assetSourceSchema = z.enum(assetSources);

export const assetUsageKinds = ["style_reference", "web_asset", "issue_screenshot"] as const;
export const assetUsageKindSchema = z.enum(assetUsageKinds);
export type AssetUsageKind = z.infer<typeof assetUsageKindSchema>;

export const messageRoles = ["user", "assistant", "system"] as const;
export const messageRoleSchema = z.enum(messageRoles);

export const messageTypes = [
    "chat",
    "plan_card",
    "design_card",
    "video_card",
    "delivery_result",
    "error_notice",
    "instruction_followup",
] as const;
export const messageTypeSchema = z.enum(messageTypes);

export const messageStatuses = [
    "pending",
    "streaming",
    "completed",
    "failed",
    "cancelled",
] as const;
export const messageStatusSchema = z.enum(messageStatuses);

export const agentRoles = [
    "product_manager",
    "architect",
    "designer",
    "engineer",
    "qa_engineer",
] as const;
export const agentRoleSchema = z.enum(agentRoles);
export type AgentRole = z.infer<typeof agentRoleSchema>;

export const agentTaskStatuses = [
    "pending",
    "blocked",
    "ready",
    "running",
    "waiting_for_user",
    "succeeded",
    "failed",
    "skipped",
    "cancelled",
] as const;
export const agentTaskStatusSchema = z.enum(agentTaskStatuses);

export const agentExecutionStatuses = [
    "created",
    "running",
    "succeeded",
    "failed",
    "cancelled",
    "interrupted",
] as const;
export const agentExecutionStatusSchema = z.enum(agentExecutionStatuses);

export const toolCallStatuses = [
    "pending",
    "running",
    "succeeded",
    "failed",
    "cancelled",
    "unknown",
] as const;
export const toolCallStatusSchema = z.enum(toolCallStatuses);
export type ToolCallStatus = z.infer<typeof toolCallStatusSchema>;

export const sideEffectLevels = ["read_only", "sandbox_write", "stateful_external"] as const;
export const sideEffectLevelSchema = z.enum(sideEffectLevels);

export const interactionKinds = [
    "clarification",
    "plan_approval",
    "delivery_confirmation",
    "scope_change_confirmation",
    "base_version_confirmation",
    "screenshot_confirmation",
    "external_api_downgrade",
] as const;
export const interactionKindSchema = z.enum(interactionKinds);
export type InteractionKind = z.infer<typeof interactionKindSchema>;

export const blockingScopes = ["operation", "task"] as const;
export const blockingScopeSchema = z.enum(blockingScopes);

export const interactionStatuses = [
    "pending",
    "answered",
    "rejected",
    "expired",
    "superseded",
    "cancelled",
] as const;
export const interactionStatusSchema = z.enum(interactionStatuses);
export type InteractionStatus = z.infer<typeof interactionStatusSchema>;

export const impactLevels = ["unassessed", "low", "high", "unknown"] as const;
export const impactLevelSchema = z.enum(impactLevels);
export type ImpactLevel = z.infer<typeof impactLevelSchema>;

export const candidateStatuses = [
    "created",
    "building",
    "verifying",
    "ready",
    "rejected",
    "superseded",
    "discarded",
    "committed",
] as const;
export const candidateStatusSchema = z.enum(candidateStatuses);

export const buildStatuses = ["pending", "building", "succeeded", "failed", "cancelled"] as const;
export const buildStatusSchema = z.enum(buildStatuses);

export const verificationExecutionStatuses = [
    "queued",
    "running",
    "completed",
    "errored",
    "timed_out",
    "cancelled",
] as const;
export const verificationExecutionStatusSchema = z.enum(verificationExecutionStatuses);
export type VerificationExecutionStatus = z.infer<typeof verificationExecutionStatusSchema>;

export const verificationVerdicts = ["pending", "passed", "failed", "inconclusive"] as const;
export const verificationVerdictSchema = z.enum(verificationVerdicts);
export type VerificationVerdict = z.infer<typeof verificationVerdictSchema>;

export const previewKinds = ["owner_current", "candidate", "historical", "share_demo"] as const;
export const previewKindSchema = z.enum(previewKinds);

export const previewStatuses = [
    "starting",
    "ready",
    "sleeping",
    "expired",
    "failed",
    "revoked",
] as const;
export const previewStatusSchema = z.enum(previewStatuses);

export const shareExpiryPresets = ["1d", "7d", "30d", "never"] as const;
export const shareExpiryPresetSchema = z.enum(shareExpiryPresets);
export type ShareExpiryPreset = z.infer<typeof shareExpiryPresetSchema>;

export const interruptionReasons = ["user_interrupt", "user_steer", "lease_expired"] as const;
export const interruptionReasonSchema = z.enum(interruptionReasons);

export const mediaJobStatuses = [
    "queued",
    "submitting",
    "generating",
    "downloading",
    "ready",
    "failed",
    "cancelling",
    "cancelled",
] as const;
export const mediaJobStatusSchema = z.enum(mediaJobStatuses);
export type MediaJobStatus = z.infer<typeof mediaJobStatusSchema>;

export const videoResolutions = ["720p", "1080p"] as const;
export const videoResolutionSchema = z.enum(videoResolutions);
export type VideoResolution = z.infer<typeof videoResolutionSchema>;

export const videoAspectRatios = ["16:9", "9:16", "1:1"] as const;
export const videoAspectRatioSchema = z.enum(videoAspectRatios);
export type VideoAspectRatio = z.infer<typeof videoAspectRatioSchema>;

export const memoryCategories = [
    "requirement",
    "constraint",
    "decision",
    "architecture",
    "auth_rule",
    "delivery_summary",
] as const;
export const memoryCategorySchema = z.enum(memoryCategories);
export type MemoryCategory = z.infer<typeof memoryCategorySchema>;

export const memorySourceTypes = ["user_explicit", "model_inferred", "operation"] as const;
export const memorySourceTypeSchema = z.enum(memorySourceTypes);
export type MemorySourceType = z.infer<typeof memorySourceTypeSchema>;

export const memoryStatuses = ["active", "superseded"] as const;
export const memoryStatusSchema = z.enum(memoryStatuses);
export type MemoryStatus = z.infer<typeof memoryStatusSchema>;

export const requirementStatuses = ["active", "superseded"] as const;
export const requirementStatusSchema = z.enum(requirementStatuses);
export type RequirementStatus = z.infer<typeof requirementStatusSchema>;
