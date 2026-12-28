import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type {
    ImpactLevel,
    VerificationExecutionStatus,
    VerificationVerdict,
} from "@app-builder/contracts";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    applicationEnvironments,
    agentExecutions,
    agentRuns,
    agentTasks,
    assets,
    deliveryCandidates,
    messageAssets,
    messages,
    operationInstructions,
    projectOperations,
    projectRemixGrants,
    projectShares,
    projectVersionAssets,
    projectVersions,
    projects,
    verificationRuns,
} from "../../infrastructure/db/schema/index.js";
import { AppError } from "../errors.js";
import { appendOperationEvent } from "../operations/operation-service.js";
import { closeRunClock } from "../../orchestration/run-budget.js";

export interface VerificationItemOutcome {
    severity: "blocking" | "warning";
    outcome: "passed" | "failed" | "not_executed" | "inconclusive";
}

export interface CommitCandidateInput {
    projectId: bigint;
    operationId: bigint;
    candidateId: bigint;
    summary: string;
    runtimeManifest: Record<string, unknown>;
    deliveryVisibility: "keep_public" | "make_private";
    expectedExecutionId?: bigint;
    signal?: AbortSignal;
    expectedWorkerId?: string;
    restoredFromVersionId?: bigint | null;
}

export function evaluateVerificationVerdict(
    executionStatus: VerificationExecutionStatus,
    items: readonly VerificationItemOutcome[],
): VerificationVerdict {
    if (executionStatus !== "completed") {
        return executionStatus === "queued" || executionStatus === "running"
            ? "pending"
            : "inconclusive";
    }
    const blocking = items.filter((item) => item.severity === "blocking");
    if (blocking.some((item) => item.outcome === "failed")) {
        return "failed";
    }
    return blocking.some((item) => item.outcome !== "passed") ? "inconclusive" : "passed";
}

export function evaluateMergeApprovalGate(input: {
    impactLevel: ImpactLevel;
    hasActivePublicShare: boolean;
    hadPublicConfirmationGate: boolean;
}): { requiresConfirmation: boolean; nextHadPublicGate: boolean; reason: string | null } {
    if (input.impactLevel === "unassessed") {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: "Impact assessment is required before merge evaluation",
        });
    }
    const nextHadPublicGate = input.hadPublicConfirmationGate || input.hasActivePublicShare;
    if (nextHadPublicGate) {
        return {
            requiresConfirmation: true,
            nextHadPublicGate: true,
            reason: "public_share_confirmation_required",
        };
    }
    if (input.impactLevel === "high" || input.impactLevel === "unknown") {
        return {
            requiresConfirmation: true,
            nextHadPublicGate: false,
            reason: "high_impact_confirmation_required",
        };
    }
    return { requiresConfirmation: false, nextHadPublicGate: false, reason: null };
}

export const PENDING_INSTRUCTIONS_MESSAGE =
    "Unresolved follow-up instructions block version commit";

export function isPendingInstructionConflict(error: unknown): boolean {
    return (
        error instanceof AppError &&
        error.statusCode === 409 &&
        error.message === PENDING_INSTRUCTIONS_MESSAGE
    );
}

export async function assertNoPendingInstructions(tx: DatabaseTransaction, operationId: bigint) {
    const unresolved = await tx
        .select({ id: operationInstructions.id })
        .from(operationInstructions)
        .where(
            and(
                eq(operationInstructions.operationId, operationId),
                inArray(operationInstructions.status, [
                    "pending",
                    "evaluating",
                    "awaiting_confirmation",
                ]),
            ),
        )
        .limit(1);
    if (unresolved.length > 0) {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: PENDING_INSTRUCTIONS_MESSAGE,
        });
    }
}

async function assertCandidateReady(
    tx: DatabaseTransaction,
    projectId: bigint,
    operationId: bigint,
    candidateId: bigint,
) {
    await assertNoPendingInstructions(tx, operationId);
    const [cand] = await tx
        .select()
        .from(deliveryCandidates)
        .where(
            and(
                eq(deliveryCandidates.projectId, projectId),
                eq(deliveryCandidates.id, candidateId),
            ),
        )
        .for("update");
    if (!cand || cand.status !== "ready") {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: "Delivery candidate is not ready to commit",
        });
    }
    if (cand.latestVerificationRunId) {
        const [vRun] = await tx
            .select()
            .from(verificationRuns)
            .where(eq(verificationRuns.id, cand.latestVerificationRunId))
            .limit(1);
        if (!vRun || vRun.verdict !== "passed" || vRun.executionStatus !== "completed") {
            throw new AppError({
                statusCode: 409,
                code: "VALIDATION_ERROR",
                message: "Verification run has not passed",
            });
        }
    }
    return cand;
}

async function persistCommittedVersion(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: typeof projectOperations.$inferSelect,
    cand: typeof deliveryCandidates.$inferSelect,
    input: CommitCandidateInput,
    now: Date,
) {
    const maxRows = await tx
        .select({ maxVer: sql<string>`COALESCE(MAX(${projectVersions.versionNumber}), 0)` })
        .from(projectVersions)
        .where(eq(projectVersions.projectId, project.id));
    const nextVersionNumber = BigInt(maxRows[0]?.maxVer ?? "0") + 1n;

    const [version] = await tx
        .insert(projectVersions)
        .values({
            publicId: nanoid(21),
            projectId: project.id,
            versionNumber: nextVersionNumber,
            repositoryId: cand.repositoryId,
            commitOid: cand.commitOid,
            gitRef: `refs/versions/v${nextVersionNumber.toString()}`,
            operationId: op.id,
            candidateId: cand.id,
            baseVersionId: cand.baseVersionId,
            previousVersionId: project.currentVersionId,
            restoredFromVersionId: input.restoredFromVersionId ?? null,
            acceptanceSetId: cand.acceptanceSetId,
            runtimeManifest: input.runtimeManifest,
            summary: input.summary,
        })
        .returning();

    await tx
        .update(projects)
        .set({ currentVersionId: version!.id, lastActivityAt: now, updatedAt: now })
        .where(eq(projects.id, project.id));
    await tx
        .update(deliveryCandidates)
        .set({ status: "committed", committedVersionId: version!.id, updatedAt: now })
        .where(eq(deliveryCandidates.id, cand.id));
    await bindRuntimeVersionAssetsTx(tx, {
        project,
        operationId: op.id,
        newVersionId: version!.id,
        sourceVersionId: input.restoredFromVersionId ?? project.currentVersionId,
        isRestore: Boolean(input.restoredFromVersionId),
    });
    return { version: version!, nextVersionNumber };
}

function sanitizeRuntimeAssetName(raw: string, fallbackId: string): string {
    const base = raw.split(/[\\/]/).pop() ?? "";
    const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
    return cleaned || `asset-${fallbackId}.bin`;
}

async function carryForwardVersionAssetsTx(
    tx: DatabaseTransaction,
    projectId: bigint,
    sourceVersionId: bigint | null,
    newVersionId: bigint,
): Promise<Set<bigint>> {
    const seen = new Set<bigint>();
    if (!sourceVersionId) return seen;
    const prevLinks = await tx
        .select()
        .from(projectVersionAssets)
        .where(
            and(
                eq(projectVersionAssets.projectId, projectId),
                eq(projectVersionAssets.versionId, sourceVersionId),
            ),
        );
    for (const link of prevLinks) {
        seen.add(link.assetId);
        await tx.insert(projectVersionAssets).values({
            projectId,
            versionId: newVersionId,
            assetId: link.assetId,
            usageKind: link.usageKind,
            isRequiredForRuntime: link.isRequiredForRuntime,
            appPath: link.appPath,
        });
    }
    return seen;
}

async function collectOperationMessageIdsTx(
    tx: DatabaseTransaction,
    operationId: bigint,
    inputMessageId: bigint | null,
): Promise<bigint[]> {
    const ids = new Set<bigint>();
    if (inputMessageId !== null) ids.add(inputMessageId);
    const instructions = await tx
        .select({ messageId: operationInstructions.messageId })
        .from(operationInstructions)
        .where(eq(operationInstructions.operationId, operationId));
    for (const row of instructions) {
        ids.add(row.messageId);
    }
    return [...ids];
}

async function bindRuntimeVersionAssetsTx(
    tx: DatabaseTransaction,
    params: {
        project: typeof projects.$inferSelect;
        operationId: bigint;
        newVersionId: bigint;
        sourceVersionId: bigint | null;
        isRestore: boolean;
    },
): Promise<void> {
    const seen = await carryForwardVersionAssetsTx(
        tx,
        params.project.id,
        params.sourceVersionId,
        params.newVersionId,
    );
    if (params.isRestore) return;
    const [run] = await tx
        .select({
            inputMessageId: agentRuns.inputMessageId,
            conversationId: agentRuns.conversationId,
        })
        .from(agentRuns)
        .where(eq(agentRuns.operationId, params.operationId))
        .limit(1);
    if (!run) return;
    const opMessageIds = await collectOperationMessageIdsTx(
        tx,
        params.operationId,
        run.inputMessageId,
    );
    if (opMessageIds.length === 0) return;
    const attached = await tx
        .select({
            assetId: assets.id,
            publicId: assets.publicId,
            mimeType: assets.mimeType,
            originalFilename: assets.originalFilename,
        })
        .from(messageAssets)
        .innerJoin(messages, eq(messages.id, messageAssets.messageId))
        .innerJoin(assets, eq(assets.id, messageAssets.assetId))
        .where(
            and(
                inArray(messageAssets.messageId, opMessageIds),
                eq(messages.conversationId, run.conversationId),
                eq(messageAssets.usageKind, "web_asset"),
                eq(assets.projectId, params.project.id),
                eq(assets.status, "ready"),
            ),
        );
    for (const item of attached) {
        if (seen.has(item.assetId) || !item.mimeType.startsWith("video/")) continue;
        seen.add(item.assetId);
        const safeName = sanitizeRuntimeAssetName(item.originalFilename, item.publicId);
        await tx.insert(projectVersionAssets).values({
            projectId: params.project.id,
            versionId: params.newVersionId,
            assetId: item.assetId,
            usageKind: "web_asset",
            isRequiredForRuntime: true,
            appPath: `public/media/${safeName}`,
        });
    }
}

async function finalizeCommitSideEffects(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: typeof projectOperations.$inferSelect,
    version: typeof projectVersions.$inferSelect,
    nextVersionNumber: bigint,
    visibility: CommitCandidateInput["deliveryVisibility"],
    now: Date,
) {
    await tx
        .update(applicationEnvironments)
        .set({
            activeVersionId: version.id,
            runtimeGeneration: sql`${applicationEnvironments.runtimeGeneration} + 1`,
            updatedAt: now,
        })
        .where(
            and(
                eq(applicationEnvironments.projectId, project.id),
                eq(applicationEnvironments.kind, "owner_preview"),
            ),
        );
    if (visibility === "make_private") {
        await tx
            .update(projectShares)
            .set({ revokedAt: now, revokedReason: "private_delivery", updatedAt: now })
            .where(and(eq(projectShares.projectId, project.id), isNull(projectShares.revokedAt)));
    }
    await tx
        .update(projectRemixGrants)
        .set({ revokedAt: now, revokedReason: "version_changed" })
        .where(
            and(eq(projectRemixGrants.projectId, project.id), isNull(projectRemixGrants.revokedAt)),
        );
    await tx
        .update(projectOperations)
        .set({
            status: "succeeded",
            finishedAt: now,
            updatedAt: now,
            budgetSnapshot: closeRunClock(now),
        })
        .where(eq(projectOperations.id, op.id));
    await appendOperationEvent(tx, {
        projectId: project.id,
        projectPublicId: project.publicId,
        operationId: op.id,
        operationPublicId: op.publicId,
        eventType: "version.committed",
        visibility: "user",
        payload: { versionId: version.publicId, versionNumber: Number(nextVersionNumber) },
    });
}

export async function commitDeliveryCandidate(db: AppDatabase, input: CommitCandidateInput) {
    return db.transaction(async (tx) => {
        const [project] = await tx
            .select()
            .from(projects)
            .where(eq(projects.id, input.projectId))
            .for("update");
        const [op] = await tx
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, input.operationId))
            .for("update");
        const now = new Date();
        if (!project || !op || op.status !== "running") {
            throw new AppError({
                statusCode: 409,
                code: "VALIDATION_ERROR",
                message: "Operation not running",
            });
        }
        if (op.expectedCurrentVersionId !== project.currentVersionId) {
            throw new AppError({
                statusCode: 409,
                code: "BASE_VERSION_STALE",
                message: "Project current version changed before commit",
            });
        }
        if (input.expectedExecutionId !== undefined) {
            const [owner] = await tx
                .select({
                    id: agentExecutions.id,
                    status: agentExecutions.status,
                    leaseExpiresAt: agentExecutions.leaseExpiresAt,
                    leaseGeneration: agentExecutions.leaseGeneration,
                    workerId: agentExecutions.workerId,
                    currentExecutionId: agentTasks.currentExecutionId,
                    taskInputRevision: agentTasks.inputRevision,
                })
                .from(agentExecutions)
                .innerJoin(agentTasks, eq(agentTasks.id, agentExecutions.taskId))
                .where(
                    and(
                        eq(agentExecutions.id, input.expectedExecutionId),
                        eq(agentExecutions.runId, op.id),
                        eq(agentExecutions.projectId, project.id),
                    ),
                )
                .for("update");
            if (
                !owner ||
                owner.status !== "running" ||
                owner.currentExecutionId !== input.expectedExecutionId ||
                owner.leaseGeneration !== 1n ||
                owner.workerId === null ||
                owner.workerId !== op.workerId ||
                !op.workerLeaseExpiresAt ||
                op.workerLeaseExpiresAt.getTime() <= now.getTime() ||
                !owner.leaseExpiresAt ||
                owner.leaseExpiresAt.getTime() <= now.getTime() ||
                owner.taskInputRevision !== op.inputRevision
            ) {
                throw new AppError({
                    statusCode: 409,
                    code: "PROJECT_WRITE_LOCKED",
                    message: "The operation execution no longer owns delivery.",
                });
            }
            const [otherLive] = await tx
                .select({ id: agentExecutions.id })
                .from(agentExecutions)
                .where(
                    and(
                        eq(agentExecutions.runId, op.id),
                        inArray(agentExecutions.status, ["created", "running"]),
                        ne(agentExecutions.id, input.expectedExecutionId),
                    ),
                )
                .limit(1);
            if (otherLive) {
                throw new AppError({
                    statusCode: 409,
                    code: "PROJECT_WRITE_LOCKED",
                    message: "Another operation execution is still active.",
                });
            }
        } else if (
            input.expectedWorkerId !== undefined &&
            (op.workerId !== input.expectedWorkerId ||
                !op.workerLeaseExpiresAt ||
                op.workerLeaseExpiresAt.getTime() <= now.getTime())
        ) {
            throw new AppError({
                statusCode: 409,
                code: "PROJECT_WRITE_LOCKED",
                message: "The operation worker claim no longer owns delivery.",
            });
        }
        const cand = await assertCandidateReady(tx, project.id, op.id, input.candidateId);
        input.signal?.throwIfAborted();
        const { version, nextVersionNumber } = await persistCommittedVersion(
            tx,
            project,
            op,
            cand,
            input,
            now,
        );
        await finalizeCommitSideEffects(
            tx,
            project,
            op,
            version,
            nextVersionNumber,
            input.deliveryVisibility,
            now,
        );
        return { versionId: version.publicId, versionNumber: Number(nextVersionNumber) };
    });
}
