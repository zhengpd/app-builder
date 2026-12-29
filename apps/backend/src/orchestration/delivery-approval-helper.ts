import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { ExecutionLeaseLost } from "./execution-fence.js";
import { nanoid } from "nanoid";
import { evaluateMergeApprovalGate } from "../domains/delivery/delivery-gate-service.js";
import { materializeCommittedOperationInteractionMemories } from "../domains/memory/interaction-memory-hook.js";
import { syncStructuredRequirements } from "../domains/memory/requirement-sync-service.js";
import { redactSensitiveToolText } from "./tool-persistence.js";
import { appendOperationEvent } from "../domains/operations/operation-service.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    agentRuns,
    artifacts,
    conversations,
    deliveryCandidates,
    operationInteractions,
    outboxEvents,
    projectMemories,
    projectOperations,
    projectShares,
    projects,
    projectVersions,
} from "../infrastructure/db/schema/index.js";
import type { DatabaseExecutor, DatabaseTransaction } from "../infrastructure/db/tx.js";
import type { LoadedOpContext, LoopRunResult } from "./operation-loop.js";
import { appendAssistantMessage, transitionOperationStatus } from "./orchestration-helpers.js";
import { persistClarificationInteraction, persistPlanApprovalRecords } from "./tool-executor.js";
import { supersedeUnpublishedPendingInteractions } from "./tool-persistence.js";
import { closeRunClock } from "./run-budget.js";
import { assertNoPendingInstructions } from "../domains/delivery/delivery-gate-service.js";

const DELIVERY_INTERACTION_KINDS = ["delivery_confirmation", "delivery_approval"] as const;
const INTERACTION_TTL_MS = 24 * 60 * 60 * 1000;

export async function emitInteractionRequestedEvent(
    db: DatabaseExecutor,
    ctx: LoadedOpContext,
    payload: {
        readonly interactionId: string;
        readonly kind: "plan_approval" | "clarification" | "scope_change_confirmation";
        readonly promptPayload: Record<string, unknown>;
    },
): Promise<void> {
    await db.transaction(async (tx) => {
        await appendOperationEvent(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            eventType: "interaction.requested",
            visibility: "user",
            payload: {
                operationId: ctx.operation.publicId,
                interactionId: payload.interactionId,
                kind: payload.kind,
                blockingScope: "operation",
                status: "pending",
                promptPayload: payload.promptPayload,
            },
        });
    });
}

function clarificationPromptPayload(
    options: readonly string[] | undefined,
    reason: string | undefined,
) {
    return {
        ...(options && options.length > 0 ? { options: [...options] } : {}),
        ...(reason ? { reason } : {}),
    };
}

export async function finalizeClarificationRequest(
    db: DatabaseExecutor,
    ctx: LoadedOpContext,
    loopRes: LoopRunResult,
): Promise<void> {
    await db.transaction(async (tx) => {
        const question = loopRes.finished?.summary || loopRes.finalText || "Could you clarify?";
        const options = loopRes.finished?.options;
        const reason = loopRes.finished?.reason;
        let interactionId = loopRes.finished?.interactionId;
        if (!interactionId) {
            await supersedeUnpublishedPendingInteractions(tx, ctx.operation.id, new Date());
            interactionId = (
                await persistClarificationInteraction(tx, {
                    projectId: ctx.project.id,
                    operationId: ctx.operation.id,
                    question,
                    options,
                    reason,
                })
            ).interactionId;
        }
        const promptPayload = { question, ...clarificationPromptPayload(options, reason) };
        await appendAssistantMessage(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            conversationId: ctx.conversation.id,
            conversationPublicId: ctx.conversation.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            type: "chat",
            content: question,
            metadata: { interactionId, ...promptPayload },
        });
        await emitInteractionRequestedEvent(tx, ctx, {
            interactionId,
            kind: "clarification",
            promptPayload,
        });
        const transitioned = await transitionOperationStatus(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            kind: ctx.operation.kind,
            status: "waiting_for_user",
            expectedStatus: "running",
            expectedWorkerId: ctx.workerId,
            phase: ctx.operation.kind === "plan" ? "planning" : "analyzing",
        });
        if (!transitioned) throw new ExecutionLeaseLost();
    });
}

export async function finalizePlanApproval(
    db: AppDatabase,
    ctx: LoadedOpContext,
    loopRes: LoopRunResult,
): Promise<void> {
    await db.transaction(async (tx) => {
        const summary =
            loopRes.finished?.summary || loopRes.finalText || "Plan ready for your review.";
        const criteria = loopRes.finished?.acceptanceCriteria ?? [];
        let persisted = loopRes.finished?.interactionId
            ? {
                  interactionId: loopRes.finished.interactionId,
                  planArtifactId: loopRes.finished.planArtifactId,
              }
            : undefined;
        if (!persisted) {
            await supersedeUnpublishedPendingInteractions(tx, ctx.operation.id, new Date());
            persisted = await persistPlanApprovalRecords(tx, {
                projectId: ctx.project.id,
                operationId: ctx.operation.id,
                summary,
                acceptanceCriteria: criteria,
            });
        }
        await appendAssistantMessage(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            conversationId: ctx.conversation.id,
            conversationPublicId: ctx.conversation.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            type: "plan_card",
            content: summary,
            metadata: { ...persisted, acceptanceCriteria: criteria },
        });
        await emitInteractionRequestedEvent(tx, ctx, {
            interactionId: persisted.interactionId,
            kind: "plan_approval",
            promptPayload: {
                summary,
                acceptanceCriteria: criteria,
                artifactId: persisted.planArtifactId,
            },
        });
        const transitioned = await transitionOperationStatus(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            kind: ctx.operation.kind,
            status: "waiting_for_user",
            expectedStatus: "running",
            expectedWorkerId: ctx.workerId,
            phase: "planning",
        });
        if (!transitioned) throw new ExecutionLeaseLost();
    });
}

export async function loadAnsweredInteractions(db: AppDatabase, operationId: bigint) {
    return db
        .select()
        .from(operationInteractions)
        .where(
            and(
                eq(operationInteractions.operationId, operationId),
                eq(operationInteractions.status, "answered"),
            ),
        )
        .orderBy(desc(operationInteractions.resolvedAt), desc(operationInteractions.id));
}

export async function findReadyDeliveryCandidate(
    db: AppDatabase,
    projectId: bigint,
    operationId: bigint,
) {
    const [cand] = await db
        .select()
        .from(deliveryCandidates)
        .where(
            and(
                eq(deliveryCandidates.projectId, projectId),
                eq(deliveryCandidates.operationId, operationId),
                eq(deliveryCandidates.status, "ready"),
            ),
        )
        .orderBy(desc(deliveryCandidates.createdAt))
        .limit(1);
    return cand ?? null;
}

async function enqueueBuildOperationEvents(
    tx: DatabaseTransaction,
    ctx: LoadedOpContext,
    buildOp: { readonly id: bigint; readonly publicId: string },
): Promise<void> {
    await appendOperationEvent(tx, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        operationId: buildOp.id,
        operationPublicId: buildOp.publicId,
        eventType: "operation.status_changed",
        visibility: "user",
        payload: {
            operationId: buildOp.publicId,
            kind: "build",
            status: "queued",
            phase: "analyzing",
        },
    });
    await tx.insert(outboxEvents).values({
        eventId: nanoid(24),
        aggregateType: "project_operation",
        aggregateId: buildOp.id,
        topic: "queue:agent-execution",
        eventType: "operation.queued",
        payload: {
            projectPublicId: ctx.project.publicId,
            operationPublicId: buildOp.publicId,
        },
    });
}

async function insertQueuedBuildOperation(
    tx: DatabaseTransaction,
    ctx: LoadedOpContext,
    approvedPlanArtifactId: bigint,
): Promise<string> {
    const [buildOp] = await tx
        .insert(projectOperations)
        .values({
            publicId: nanoid(21),
            projectId: ctx.project.id,
            initiatedByUserId: ctx.operation.initiatedByUserId,
            kind: "build",
            status: "queued",
            phase: "analyzing",
            baseVersionId: ctx.project.currentVersionId,
            expectedCurrentVersionId: ctx.project.currentVersionId,
        })
        .returning();
    await tx.insert(agentRuns).values({
        operationId: buildOp!.id,
        projectId: ctx.project.id,
        conversationId: ctx.conversation.id,
        inputMessageId: ctx.run.inputMessageId,
        approvedPlanArtifactId,
        orchestratorVersion: "v1",
        runtimeVersion: "v1",
    });
    await enqueueBuildOperationEvents(tx, ctx, buildOp!);
    return buildOp!.publicId;
}

export async function handoffApprovedPlanToBuild(
    db: AppDatabase,
    ctx: LoadedOpContext,
    approval: typeof operationInteractions.$inferSelect,
): Promise<{ buildOperationPublicId: string | null }> {
    const now = new Date();
    return db.transaction(async (tx) => {
        const [project] = await tx
            .select({ currentVersionId: projects.currentVersionId })
            .from(projects)
            .where(eq(projects.id, ctx.project.id))
            .for("update");
        if (
            !project ||
            project.currentVersionId !== ctx.operation.baseVersionId ||
            project.currentVersionId !== ctx.project.currentVersionId
        ) {
            throw Object.assign(
                new Error("The project version changed after the plan was prepared."),
                {
                    errorCode: "BASE_VERSION_STALE",
                },
            );
        }
        const binding = approval.bindingSnapshot as {
            planArtifactId?: string;
            inputRevision?: number;
        };
        const [plan] =
            binding?.planArtifactId && binding.inputRevision === ctx.operation.inputRevision
                ? await tx
                      .select({ id: artifacts.id })
                      .from(artifacts)
                      .where(
                          and(
                              eq(artifacts.publicId, binding.planArtifactId),
                              eq(artifacts.projectId, ctx.project.id),
                              eq(artifacts.sourceOperationId, ctx.operation.id),
                              eq(artifacts.inputRevision, ctx.operation.inputRevision),
                              eq(artifacts.kind, "plan"),
                              ctx.operation.baseVersionId === null
                                  ? isNull(artifacts.baseVersionId)
                                  : eq(artifacts.baseVersionId, ctx.operation.baseVersionId),
                          ),
                      )
                      .limit(1)
                : [];
        if (!plan) {
            throw Object.assign(
                new Error("Approved plan could not be matched to the operation input revision."),
                {
                    errorCode: "INTERACTION_EXPIRED",
                },
            );
        }
        await assertNoPendingInstructions(tx, ctx.operation.id);
        const [updated] = await tx
            .update(projectOperations)
            .set({
                status: "succeeded",
                phase: null,
                finishedAt: now,
                updatedAt: now,
                budgetSnapshot: closeRunClock(now),
            })
            .where(
                and(
                    eq(projectOperations.id, ctx.operation.id),
                    eq(projectOperations.status, "preparing"),
                    eq(projectOperations.inputRevision, ctx.operation.inputRevision),
                ),
            )
            .returning({ id: projectOperations.id });
        if (!updated) return { buildOperationPublicId: null };
        await appendOperationEvent(tx, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            eventType: "operation.status_changed",
            visibility: "user",
            payload: {
                operationId: ctx.operation.publicId,
                kind: ctx.operation.kind,
                status: "succeeded",
                phase: null,
                finishedAt: now.toISOString(),
            },
        });
        const [activeWriter] = await tx
            .select({ publicId: projectOperations.publicId })
            .from(projectOperations)
            .where(
                and(
                    eq(projectOperations.projectId, ctx.project.id),
                    inArray(projectOperations.kind, ["build", "restore"]),
                    isNull(projectOperations.finishedAt),
                ),
            )
            .limit(1);
        if (activeWriter) return { buildOperationPublicId: activeWriter.publicId };
        const buildOperationPublicId = await insertQueuedBuildOperation(tx, ctx, plan.id);
        return { buildOperationPublicId };
    });
}

export function deliveryApprovalMatchesCandidate(
    row: { readonly bindingSnapshot: unknown },
    candidate: { readonly publicId: string; readonly commitOid: string },
): boolean {
    const binding = row.bindingSnapshot as { candidateId?: unknown; commitOid?: unknown } | null;
    return binding?.candidateId === candidate.publicId && binding.commitOid === candidate.commitOid;
}

export async function checkAndPauseForDeliveryApproval(
    db: AppDatabase,
    ctx: LoadedOpContext,
    candidate: {
        readonly id: bigint;
        readonly publicId: string;
        readonly commitOid: string;
        readonly hadPublicConfirmationGate: boolean;
    },
    summary: string,
): Promise<boolean> {
    const [activeShare] = await db
        .select({ id: projectShares.id })
        .from(projectShares)
        .where(and(eq(projectShares.projectId, ctx.project.id), isNull(projectShares.revokedAt)))
        .limit(1);
    const gate = evaluateMergeApprovalGate({
        impactLevel: "low",
        hasActivePublicShare: Boolean(activeShare),
        hadPublicConfirmationGate: candidate.hadPublicConfirmationGate,
    });
    if (!gate.requiresConfirmation) return false;
    const answered = await loadAnsweredInteractions(db, ctx.operation.id);
    if (
        answered.some(
            (item) =>
                (DELIVERY_INTERACTION_KINDS as readonly string[]).includes(item.kind) &&
                deliveryApprovalMatchesCandidate(item, candidate),
        )
    ) {
        return false;
    }
    await persistDeliveryApprovalPause(db, ctx, candidate, gate, Boolean(activeShare), summary);
    return true;
}

async function persistDeliveryApprovalPause(
    db: AppDatabase,
    ctx: LoadedOpContext,
    candidate: { readonly id: bigint; readonly publicId: string; readonly commitOid: string },
    gate: { readonly nextHadPublicGate: boolean; readonly reason: string | null },
    hasActivePublicShare: boolean,
    summary: string,
): Promise<void> {
    await db.transaction(async (tx) =>
        applyDeliveryApprovalPauseTx(tx, ctx, candidate, gate, hasActivePublicShare, summary),
    );
}

async function applyDeliveryApprovalPauseTx(
    tx: DatabaseTransaction,
    ctx: LoadedOpContext,
    candidate: { readonly id: bigint; readonly publicId: string; readonly commitOid: string },
    gate: { readonly nextHadPublicGate: boolean; readonly reason: string | null },
    hasActivePublicShare: boolean,
    summary: string,
): Promise<void> {
    const interactionId = nanoid(21);
    const promptPayload = {
        summary,
        candidateId: candidate.publicId,
        reason: gate.reason,
        hasActivePublicShare,
    };
    await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, ctx.project.id))
        .for("update");
    await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.id, ctx.conversation.id))
        .for("update");
    const [lockedOp] = await tx
        .select({ id: projectOperations.id })
        .from(projectOperations)
        .where(eq(projectOperations.id, ctx.operation.id))
        .for("update");
    if (!lockedOp) throw new ExecutionLeaseLost();
    await assertNoPendingInstructions(tx, ctx.operation.id);
    await tx
        .update(deliveryCandidates)
        .set({
            requiresConfirmation: true,
            hadPublicConfirmationGate: gate.nextHadPublicGate,
            updatedAt: new Date(),
        })
        .where(eq(deliveryCandidates.id, candidate.id));
    await tx.insert(operationInteractions).values({
        publicId: interactionId,
        projectId: ctx.project.id,
        operationId: ctx.operation.id,
        kind: "delivery_confirmation",
        blockingScope: "operation",
        status: "pending",
        promptPayload,
        bindingSnapshot: { candidateId: candidate.publicId, commitOid: candidate.commitOid },
        expiresAt: new Date(Date.now() + INTERACTION_TTL_MS),
    });
    await appendOperationEvent(tx, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        eventType: "interaction.requested",
        visibility: "user",
        payload: {
            operationId: ctx.operation.publicId,
            interactionId,
            kind: "delivery_confirmation",
            blockingScope: "operation",
            status: "pending",
            promptPayload,
        },
    });
    await appendAssistantMessage(tx, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        conversationId: ctx.conversation.id,
        conversationPublicId: ctx.conversation.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        type: "chat",
        content: `Build verified. Please confirm delivery before updating the active public share.\n\n${summary}`,
        metadata: { interactionId, candidateId: candidate.publicId, reason: gate.reason },
    });
    const transitioned = await transitionOperationStatus(tx, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        kind: ctx.operation.kind,
        status: "waiting_for_user",
        expectedStatus: "running",
        expectedWorkerId: ctx.workerId,
        phase: "delivering",
    });
    if (!transitioned) throw new ExecutionLeaseLost();
}

function buildPostCommitBackgroundJobs(
    ctx: LoadedOpContext,
    committed: { readonly versionId: string; readonly versionNumber: number },
    versionDbId: bigint | undefined,
) {
    return [
        {
            eventId: nanoid(24),
            aggregateType: "project_operation",
            aggregateId: ctx.operation.id,
            topic: "queue:background",
            eventType: "conversation.summarize",
            payload: {
                projectPublicId: ctx.project.publicId,
                conversationPublicId: ctx.conversation.publicId,
                versionId: committed.versionId,
            },
        },
        {
            eventId: nanoid(24),
            aggregateType: "project_version",
            aggregateId: versionDbId ?? ctx.operation.id,
            topic: "queue:background",
            eventType: "version.thumbnail",
            payload: {
                projectPublicId: ctx.project.publicId,
                versionPublicId: committed.versionId,
                versionId: committed.versionId,
                versionNumber: committed.versionNumber,
            },
        },
        {
            eventId: nanoid(24),
            aggregateType: "project_operation",
            aggregateId: ctx.operation.id,
            topic: "queue:background",
            eventType: "memory.extract",
            payload: {
                projectPublicId: ctx.project.publicId,
                operationPublicId: ctx.operation.publicId,
                triggerKind: "build_delivery",
                versionPublicId: committed.versionId,
            },
        },
    ];
}

export async function recordPostCommitArtifacts(
    db: AppDatabase,
    ctx: LoadedOpContext,
    committed: { readonly versionId: string; readonly versionNumber: number },
    summary: string,
): Promise<void> {
    const [ver] = await db
        .select({ id: projectVersions.id })
        .from(projectVersions)
        .where(eq(projectVersions.publicId, committed.versionId))
        .limit(1);
    const [approvedPlan] = ctx.run.approvedPlanArtifactId
        ? await db
              .select({
                  id: artifacts.id,
                  sourceOperationId: artifacts.sourceOperationId,
                  contentJson: artifacts.contentJson,
              })
              .from(artifacts)
              .where(eq(artifacts.id, ctx.run.approvedPlanArtifactId))
              .limit(1)
        : [];
    const planContent = (approvedPlan?.contentJson ?? {}) as {
        summary?: unknown;
        acceptanceCriteria?: unknown;
    };
    const planCriteria = Array.isArray(planContent.acceptanceCriteria)
        ? planContent.acceptanceCriteria.map((item) => String(item)).filter(Boolean)
        : [];
    const redactedSummary = redactSensitiveToolText(summary).slice(0, 2000);
    await db.transaction(async (tx) => {
        await syncStructuredRequirements(tx, {
            projectId: ctx.project.id,
            baseVersionId: ver?.id ?? ctx.operation.baseVersionId,
            introducedInOperationId: ctx.operation.id,
            sourceType: "build_delivery",
            sourceRefId: approvedPlan?.id ?? ctx.operation.id,
            summary:
                typeof planContent.summary === "string" && planContent.summary.trim()
                    ? planContent.summary
                    : redactedSummary,
            acceptanceCriteria: planCriteria,
        });
        if (ver) {
            const sourceOpIds = [
                ctx.operation.id,
                ...(approvedPlan?.sourceOperationId ? [approvedPlan.sourceOperationId] : []),
            ];
            await materializeCommittedOperationInteractionMemories(tx, {
                projectId: ctx.project.id,
                committedVersionId: ver.id,
                operationIds: sourceOpIds,
                operationPublicId: ctx.operation.publicId,
            });
            await tx
                .insert(projectMemories)
                .values({
                    publicId: nanoid(21),
                    projectId: ctx.project.id,
                    versionId: ver.id,
                    category: "delivery_summary",
                    sourceType: "operation",
                    sourceRef: {
                        operationPublicId: ctx.operation.publicId,
                        versionId: committed.versionId,
                        versionNumber: committed.versionNumber,
                    },
                    content: redactedSummary,
                    dedupeKey: `delivery:${ctx.operation.publicId}`,
                })
                .onConflictDoNothing();
        }
        await tx
            .insert(outboxEvents)
            .values(buildPostCommitBackgroundJobs(ctx, committed, ver?.id));
    });
}
