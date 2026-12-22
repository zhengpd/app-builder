import { z } from "zod";

export const supportedLocales = ["zh-CN", "en-US"] as const;
export const localeSchema = z.enum(supportedLocales);
export type SupportedLocale = z.infer<typeof localeSchema>;

export const projectStatuses = ["active", "trashed", "purging"] as const;
export const projectStatusSchema = z.enum(projectStatuses);
export type ProjectStatus = z.infer<typeof projectStatusSchema>;

export const operationKinds = ["plan", "build", "restore"] as const;
export const operationKindSchema = z.enum(operationKinds);
export type OperationKind = z.infer<typeof operationKindSchema>;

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
