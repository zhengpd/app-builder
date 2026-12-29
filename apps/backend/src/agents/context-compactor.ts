import type { toolCallStatuses } from "@app-builder/contracts";
import { AppError } from "../domains/errors.js";

export type ToolCallStatus = (typeof toolCallStatuses)[number];

export type CompactionAction = "none" | "tier1_prune" | "tier2_checkpoint";

export interface CompactionCheckInput {
    readonly currentTokens: number;
    readonly contextWindowTokens: number;
    readonly outputReserveTokens: number;
    readonly nextToolReserveTokens: number;
    readonly forceOnContextLengthExceeded?: boolean;
}

export interface CompactionDecision {
    readonly action: CompactionAction;
    readonly effectiveBudgetTokens: number;
    readonly utilizationRatio: number;
    readonly reason: string;
}

export interface EpochProtocolMessage {
    readonly sequence: number;
    readonly turnIndex: number;
    readonly role: "user" | "assistant" | "tool";
    readonly content: string;
    readonly toolCallPairId?: string;
    readonly referencedFilePath?: string;
    readonly contentRef?: string;
    readonly isResolvedErrorLog?: boolean;
}

export interface PendingToolCallSnapshot {
    readonly toolCallId: string;
    readonly toolName: string;
    readonly status: ToolCallStatus;
}

export interface BuildCompactedSummaryInput {
    readonly epochNumber: number;
    readonly originalGoal: string;
    readonly approvedScope: string;
    readonly inputRevision: number;
    readonly modifiedFiles: readonly string[];
    readonly completedSideEffects: readonly string[];
    readonly unresolvedIssues: readonly string[];
    readonly referencedArtifactIds: readonly string[];
    readonly messages: readonly EpochProtocolMessage[];
    readonly toolCalls: readonly PendingToolCallSnapshot[];
    readonly keepRecentTurns?: number;
}

export interface AgentContextCheckpointSummary {
    readonly nextEpochNumber: number;
    readonly compactedFromEpoch: number;
    readonly original_goal: string;
    readonly approved_scope: string;
    readonly input_revision: number;
    readonly modified_files: readonly string[];
    readonly completed_side_effects: readonly string[];
    readonly unresolved_issues: readonly string[];
    readonly referenced_artifact_ids: readonly string[];
    readonly preservedRecentMessages: readonly EpochProtocolMessage[];
}

export interface ProjectMemoryRecord {
    readonly id: string;
    readonly versionId: string | null;
    readonly category: string;
    readonly summary: string;
}

export interface RequirementItem {
    readonly id: string;
    readonly title: string;
    readonly status: "active" | "superseded";
}

export interface AcceptanceCriterionItem {
    readonly id: string;
    readonly description: string;
    readonly blocking: boolean;
}

export interface ConversationSummaryRecord {
    readonly id: string;
    readonly summary: string;
    readonly coveredUntilSequence: number;
}

export interface ColdResumeInput {
    readonly projectId: string;
    readonly baseVersionId: string;
    readonly baseVersionLineageIds: readonly string[];
    readonly requirements: readonly RequirementItem[];
    readonly acceptanceCriteria: readonly AcceptanceCriterionItem[];
    readonly projectMemories: readonly ProjectMemoryRecord[];
    readonly conversationSummaries: readonly ConversationSummaryRecord[];
    readonly latestCheckpoint?: AgentContextCheckpointSummary | null;
    readonly recentVisibleMessages: readonly {
        readonly role: "user" | "assistant";
        readonly content: string;
    }[];
    readonly verifiedFileSummaries?: readonly { readonly path: string; readonly summary: string }[];
}

export interface ColdResumeContext {
    readonly epochNumber: 1;
    readonly projectId: string;
    readonly baseVersionId: string;
    readonly activeRequirements: readonly RequirementItem[];
    readonly acceptanceCriteria: readonly AcceptanceCriterionItem[];
    readonly lineageMemories: readonly ProjectMemoryRecord[];
    readonly verifiedSummaries: readonly ConversationSummaryRecord[];
    readonly latestCheckpoint: AgentContextCheckpointSummary | null;
    readonly recentVisibleMessages: readonly {
        readonly role: "user" | "assistant";
        readonly content: string;
    }[];
    readonly verifiedFileSummaries: readonly { readonly path: string; readonly summary: string }[];
}

const TIER1_THRESHOLD = 0.75;
const TIER2_THRESHOLD = 0.85;
const PRUNE_ERROR_BYTES_LIMIT = 4096;
const PRUNE_OLD_TURNS_GAP = 6;

export function computeEffectiveBudget(
    contextWindowTokens: number,
    outputReserveTokens: number,
    nextToolReserveTokens: number,
): number {
    const safetyMargin = Math.floor(contextWindowTokens * 0.1);
    return Math.max(
        1,
        contextWindowTokens - outputReserveTokens - nextToolReserveTokens - safetyMargin,
    );
}

export function shouldCompactContext(input: CompactionCheckInput): CompactionDecision {
    const effectiveBudget = computeEffectiveBudget(
        input.contextWindowTokens,
        input.outputReserveTokens,
        input.nextToolReserveTokens,
    );
    const utilizationRatio = Number((input.currentTokens / effectiveBudget).toFixed(4));

    if (input.forceOnContextLengthExceeded) {
        return {
            action: "tier2_checkpoint",
            effectiveBudgetTokens: effectiveBudget,
            utilizationRatio,
            reason: "Forced Tier 2 checkpoint after context_length_exceeded.",
        };
    }
    if (utilizationRatio >= TIER2_THRESHOLD) {
        return {
            action: "tier2_checkpoint",
            effectiveBudgetTokens: effectiveBudget,
            utilizationRatio,
            reason: "Utilization reached >= 85% of effective budget.",
        };
    }
    if (utilizationRatio >= TIER1_THRESHOLD) {
        return {
            action: "tier1_prune",
            effectiveBudgetTokens: effectiveBudget,
            utilizationRatio,
            reason: "Utilization reached >= 75% of effective budget.",
        };
    }
    return {
        action: "none",
        effectiveBudgetTokens: effectiveBudget,
        utilizationRatio,
        reason: "Context within safe effective budget.",
    };
}

export function pruneEpochMessagesTier1(
    messages: readonly EpochProtocolMessage[],
    latestTurnIndex: number,
    rereadOrModifiedPaths: ReadonlySet<string>,
): EpochProtocolMessage[] {
    const prunedPairIds = new Set<string>();

    for (const msg of messages) {
        const isOld = latestTurnIndex - msg.turnIndex >= PRUNE_OLD_TURNS_GAP;
        const isStaleFile =
            isOld &&
            msg.referencedFilePath !== undefined &&
            rereadOrModifiedPaths.has(msg.referencedFilePath);
        const isLargeResolvedError =
            msg.isResolvedErrorLog === true &&
            Buffer.byteLength(msg.content, "utf8") > PRUNE_ERROR_BYTES_LIMIT;

        if ((isStaleFile || isLargeResolvedError) && msg.toolCallPairId) {
            prunedPairIds.add(msg.toolCallPairId);
        }
    }

    return messages.map((msg) => {
        const pairPruned =
            msg.toolCallPairId !== undefined && prunedPairIds.has(msg.toolCallPairId);
        const isOld = latestTurnIndex - msg.turnIndex >= PRUNE_OLD_TURNS_GAP;
        const standalonePrune =
            !msg.toolCallPairId &&
            ((isOld &&
                msg.referencedFilePath !== undefined &&
                rereadOrModifiedPaths.has(msg.referencedFilePath)) ||
                (msg.isResolvedErrorLog === true &&
                    Buffer.byteLength(msg.content, "utf8") > PRUNE_ERROR_BYTES_LIMIT));

        if (!pairPruned && !standalonePrune) {
            return msg;
        }
        const refLabel = msg.contentRef ?? msg.referencedFilePath ?? `seq:${msg.sequence}`;
        return { ...msg, content: `[pruned: ${refLabel}]` };
    });
}

function selectPreservedRecentMessages(
    messages: readonly EpochProtocolMessage[],
    keepRecentTurns: number,
): EpochProtocolMessage[] {
    if (messages.length === 0 || keepRecentTurns <= 0) return [];
    const maxTurn = Math.max(...messages.map((m) => m.turnIndex));
    const minKeepTurn = maxTurn - keepRecentTurns + 1;
    const preservedPairIds = new Set<string>();

    for (const msg of messages) {
        if (msg.turnIndex >= minKeepTurn && msg.toolCallPairId) {
            preservedPairIds.add(msg.toolCallPairId);
        }
    }

    return messages.filter(
        (msg) =>
            msg.turnIndex >= minKeepTurn ||
            (msg.toolCallPairId !== undefined && preservedPairIds.has(msg.toolCallPairId)),
    );
}

export function buildCompactedEpochSummary(
    input: BuildCompactedSummaryInput,
): AgentContextCheckpointSummary {
    const unresolvedToolCalls = input.toolCalls.filter(
        (call) => call.status === "running" || call.status === "unknown",
    );
    if (unresolvedToolCalls.length > 0) {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: "Cannot compact epoch while tool calls remain in running or unknown status.",
            details: {
                unresolvedToolCallIds: unresolvedToolCalls.map((c) => c.toolCallId),
            },
        });
    }

    const keepTurns = input.keepRecentTurns ?? 2;
    return {
        nextEpochNumber: input.epochNumber + 1,
        compactedFromEpoch: input.epochNumber,
        original_goal: input.originalGoal,
        approved_scope: input.approvedScope,
        input_revision: input.inputRevision,
        modified_files: [...new Set(input.modifiedFiles)],
        completed_side_effects: [...input.completedSideEffects],
        unresolved_issues: [...input.unresolvedIssues],
        referenced_artifact_ids: [...new Set(input.referencedArtifactIds)],
        preservedRecentMessages: selectPreservedRecentMessages(input.messages, keepTurns),
    };
}

export function reconstructColdResumeContext(input: ColdResumeInput): ColdResumeContext {
    const lineageSet = new Set(input.baseVersionLineageIds);
    lineageSet.add(input.baseVersionId);

    const activeRequirements = input.requirements.filter((req) => req.status === "active");
    const lineageMemories = input.projectMemories.filter(
        (mem) => mem.versionId === null || lineageSet.has(mem.versionId),
    );
    const sortedSummaries = [...input.conversationSummaries].sort(
        (a, b) => a.coveredUntilSequence - b.coveredUntilSequence,
    );

    return {
        epochNumber: 1,
        projectId: input.projectId,
        baseVersionId: input.baseVersionId,
        activeRequirements,
        acceptanceCriteria: [...input.acceptanceCriteria],
        lineageMemories,
        verifiedSummaries: sortedSummaries,
        latestCheckpoint: input.latestCheckpoint ?? null,
        recentVisibleMessages: [...input.recentVisibleMessages],
        verifiedFileSummaries: [...(input.verifiedFileSummaries ?? [])],
    };
}
