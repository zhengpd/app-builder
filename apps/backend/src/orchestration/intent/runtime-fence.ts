import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { AppError } from "../../domains/errors.js";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    agentRuns,
    conversations,
    operationInteractions,
    projectOperations,
    projects,
    workspaceMembers,
} from "../../infrastructure/db/schema/index.js";
import {
    emitInteractionRequestedEvent,
    finalizeClarificationRequest,
} from "../delivery-approval-helper.js";
import { assertOperationClaim, ExecutionLeaseLost } from "../execution-fence.js";
import { OperationControlInterrupt } from "../operation-control-channel.js";
import type { LoadedOpContext } from "../operation-loop.js";
import { appendAssistantMessage, transitionOperationStatus } from "../orchestration-helpers.js";
import { assertNoPendingInstructions } from "../../domains/delivery/delivery-gate-service.js";
import { redactSensitiveToolText } from "../tool-executor.js";
import { supersedeUnpublishedPendingInteractions } from "../tool-persistence.js";

export function intentConfirmationBinding(ctx: LoadedOpContext, reason: string) {
    return {
        inputRevision: ctx.operation.inputRevision,
        baseVersionId: ctx.operation.baseVersionId?.toString() ?? null,
        currentVersionId: ctx.project.currentVersionId?.toString() ?? null,
        approvedPlanArtifactId: ctx.run.approvedPlanArtifactId?.toString() ?? null,
        reasonDigest: createHash("sha256").update(redactSensitiveToolText(reason)).digest("hex"),
    };
}

async function assertIntentAuthority(tx: DatabaseTransaction, ctx: LoadedOpContext) {
    const [[project], [member]] = await Promise.all([
        tx
            .select({
                workspaceId: projects.workspaceId,
                currentVersionId: projects.currentVersionId,
                status: projects.status,
            })
            .from(projects)
            .where(eq(projects.id, ctx.project.id))
            .for("update"),
        tx
            .select({ userId: workspaceMembers.userId })
            .from(workspaceMembers)
            .where(
                and(
                    eq(workspaceMembers.workspaceId, ctx.project.workspaceId),
                    eq(workspaceMembers.userId, ctx.operation.initiatedByUserId),
                ),
            ),
    ]);
    if (
        project?.status !== "active" ||
        project.workspaceId !== ctx.project.workspaceId ||
        !member
    ) {
        throw new AppError({
            statusCode: 403,
            code: "FORBIDDEN",
            message: "Project access is no longer available.",
        });
    }
    if (project.currentVersionId !== ctx.project.currentVersionId) {
        throw new AppError({
            statusCode: 409,
            code: "BASE_VERSION_STALE",
            message: "The project version changed while understanding this request.",
        });
    }
}

export async function assertIntentCurrent(tx: DatabaseTransaction, ctx: LoadedOpContext) {
    ctx.runSignal?.throwIfAborted();
    await assertIntentAuthority(tx, ctx);
    await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.id, ctx.conversation.id))
        .for("update");
    await assertOperationClaim(tx, ctx.operation.id, ctx.workerId);
    const [op] = await tx
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.id, ctx.operation.id))
        .for("update");
    if (op?.status === "pausing" || op?.status === "cancelling") {
        throw new OperationControlInterrupt(op.status);
    }
    if (op?.status !== "running") throw new ExecutionLeaseLost();
    const [run] = await tx
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.operationId, ctx.operation.id))
        .for("update");
    if (
        op.inputRevision !== ctx.operation.inputRevision ||
        op.baseVersionId !== ctx.operation.baseVersionId ||
        run?.approvedPlanArtifactId !== ctx.run.approvedPlanArtifactId ||
        run?.inputMessageId !== ctx.run.inputMessageId
    ) {
        throw new AppError({
            statusCode: 409,
            code: "BASE_VERSION_STALE",
            message: "The operation input changed while understanding this request.",
        });
    }
    ctx.runSignal?.throwIfAborted();
}

export async function prepareReadOnlyAnswerInTransaction(
    tx: DatabaseTransaction,
    ctx: LoadedOpContext,
    text: string,
): Promise<void> {
    await assertIntentCurrent(tx, ctx);
    await assertNoPendingInstructions(tx, ctx.operation.id);
    await appendAssistantMessage(tx, {
        ...operationIdentity(ctx),
        type: "chat",
        content: redactSensitiveToolText(text),
    });
}

export async function finalizeReadOnlyOperationInTransaction(
    tx: DatabaseTransaction,
    ctx: LoadedOpContext,
): Promise<void> {
    const changed = await transitionOperationStatus(tx, {
        ...operationIdentity(ctx),
        status: "succeeded",
        phase: null,
        markFinished: true,
        expectedStatus: "running",
        expectedWorkerId: ctx.workerId,
    });
    if (!changed) throw new ExecutionLeaseLost();
}

export async function completeReadOnlyAnswer(db: AppDatabase, ctx: LoadedOpContext, text: string) {
    await db.transaction(async (tx) => {
        await prepareReadOnlyAnswerInTransaction(tx, ctx, text);
        await finalizeReadOnlyOperationInTransaction(tx, ctx);
    });
}

export async function requestIntentClarification(
    db: AppDatabase,
    ctx: LoadedOpContext,
    questions: readonly string[],
) {
    await db.transaction(async (tx) => {
        await assertIntentCurrent(tx, ctx);
        await assertNoPendingInstructions(tx, ctx.operation.id);
        await finalizeClarificationRequest(tx, ctx, {
            stopped: false,
            finalText: questions.map(redactSensitiveToolText).join("\n"),
        });
    });
}

export async function requestIntentConfirmation(
    db: AppDatabase,
    ctx: LoadedOpContext,
    reason: string,
) {
    await db.transaction(async (tx) => {
        await assertIntentCurrent(tx, ctx);
        await assertNoPendingInstructions(tx, ctx.operation.id);
        const interactionId = nanoid(21);
        await supersedeUnpublishedPendingInteractions(tx, ctx.operation.id, new Date());
        const promptPayload = { summary: redactSensitiveToolText(reason) };
        await tx.insert(operationInteractions).values({
            publicId: interactionId,
            projectId: ctx.project.id,
            operationId: ctx.operation.id,
            kind: "scope_change_confirmation",
            blockingScope: "operation",
            status: "pending",
            promptPayload,
            bindingSnapshot: intentConfirmationBinding(ctx, reason),
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        });
        await emitInteractionRequestedEvent(tx, ctx, {
            interactionId,
            kind: "scope_change_confirmation",
            promptPayload,
        });
        const changed = await transitionOperationStatus(tx, {
            ...operationIdentity(ctx),
            status: "waiting_for_user",
            phase: "analyzing",
            expectedStatus: "running",
            expectedWorkerId: ctx.workerId,
        });
        if (!changed) throw new ExecutionLeaseLost();
    });
}

function operationIdentity(ctx: LoadedOpContext) {
    return {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        conversationId: ctx.conversation.id,
        conversationPublicId: ctx.conversation.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        kind: ctx.operation.kind,
    };
}
