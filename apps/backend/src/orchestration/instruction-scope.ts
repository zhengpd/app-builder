import { and, asc, eq, inArray } from "drizzle-orm";
import { nanoid } from "nanoid";
import { appendOperationEvent } from "../domains/operations/operation-service.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../infrastructure/db/tx.js";
import {
    agentRuns,
    messageAssets,
    messages,
    operationInstructions,
    operationInteractions,
    projectOperations,
    projects,
} from "../infrastructure/db/schema/index.js";
import {
    assertExecutionFence,
    assertOperationClaim,
    ExecutionLeaseLost,
} from "./execution-fence.js";
import { advanceInstructionRevision } from "./instruction-revisions.js";
import { evaluateInstructionScope } from "./instruction-literal-scope.js";
import type { LoadedOpContext } from "./operation-loop.js";
import { closeRunClock } from "./run-budget.js";
import { appendAssistantMessage } from "./orchestration-helpers.js";
import { conversations } from "../infrastructure/db/schema/index.js";

export interface InstructionSafePoint {
    readonly taskId?: bigint;
    readonly executionId?: bigint;
    readonly beforeScopeWait?: () => Promise<void>;
}

type Operation = typeof projectOperations.$inferSelect;
type Instruction = typeof operationInstructions.$inferSelect;

async function lockInstructionScope(tx: DatabaseTransaction, ctx: LoadedOpContext) {
    const [project] = await tx
        .select()
        .from(projects)
        .where(eq(projects.id, ctx.project.id))
        .for("update");
    await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.id, ctx.conversation.id))
        .for("update");
    const [op] = await tx
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.id, ctx.operation.id))
        .for("update");
    if (!project || !op || project.status !== "active") throw new ExecutionLeaseLost();
    await assertOperationClaim(tx, op.id, ctx.workerId);
    if (
        op.inputRevision !== ctx.operation.inputRevision ||
        op.baseVersionId !== ctx.operation.baseVersionId ||
        op.expectedCurrentVersionId !== project.currentVersionId
    ) {
        throw new ExecutionLeaseLost();
    }
    return { op, project };
}

async function nextInstruction(tx: DatabaseTransaction, op: Operation) {
    const [instruction] = await tx
        .select({ instruction: operationInstructions, message: messages })
        .from(operationInstructions)
        .innerJoin(messages, eq(messages.id, operationInstructions.messageId))
        .where(
            and(
                eq(operationInstructions.operationId, op.id),
                inArray(operationInstructions.status, ["pending", "evaluating"]),
            ),
        )
        .orderBy(asc(messages.sequence), asc(operationInstructions.id))
        .limit(1)
        .for("update", { of: operationInstructions });
    return instruction;
}

async function hasReferenceInputs(
    tx: DatabaseTransaction,
    message: Pick<typeof messages.$inferSelect, "id" | "metadata">,
): Promise<boolean> {
    if (Object.keys(message.metadata ?? {}).length) return true;
    const [attachment] = await tx
        .select({ id: messageAssets.assetId })
        .from(messageAssets)
        .where(eq(messageAssets.messageId, message.id))
        .limit(1);
    return Boolean(attachment);
}

async function isWithinAuthorizedScope(
    tx: DatabaseTransaction,
    ctx: LoadedOpContext,
    op: Operation,
    message: typeof messages.$inferSelect,
): Promise<boolean> {
    if (await hasReferenceInputs(tx, message)) return false;
    const merged = await tx
        .select({
            id: messages.id,
            metadata: messages.metadata,
            content: messages.content,
            appliedInputRevision: operationInstructions.appliedInputRevision,
        })
        .from(operationInstructions)
        .innerJoin(messages, eq(messages.id, operationInstructions.messageId))
        .where(
            and(
                eq(operationInstructions.operationId, op.id),
                eq(operationInstructions.status, "merged"),
            ),
        )
        .orderBy(asc(operationInstructions.appliedInputRevision), asc(messages.sequence));
    if (merged.some((item) => item.appliedInputRevision === null)) return false;
    const [original] = await tx
        .select({ id: messages.id, metadata: messages.metadata })
        .from(messages)
        .where(eq(messages.id, ctx.run.inputMessageId));
    if (!original || (await hasReferenceInputs(tx, original))) return false;
    for (const item of merged) {
        if (await hasReferenceInputs(tx, item)) return false;
    }
    return evaluateInstructionScope({
        original: ctx.userPrompt,
        merged: merged.map((item) => item.content),
        candidate: message.content,
    });
}

export async function emitInstructionStatus(
    tx: DatabaseTransaction,
    project: Pick<typeof projects.$inferSelect, "id" | "publicId">,
    op: Pick<Operation, "id" | "publicId">,
    instruction: Pick<
        Instruction,
        "publicId" | "scopeDecision" | "status" | "appliedInputRevision"
    >,
) {
    await appendOperationEvent(tx, {
        projectId: project.id,
        projectPublicId: project.publicId,
        operationId: op.id,
        operationPublicId: op.publicId,
        visibility: "user",
        eventType: "instruction.resolved",
        payload: {
            operationId: op.publicId,
            instructionId: instruction.publicId,
            status: instruction.status,
            scopeDecision: instruction.scopeDecision,
            ...(instruction.appliedInputRevision === null
                ? {}
                : {
                      inputRevision: instruction.appliedInputRevision,
                  }),
        },
    });
    if (instruction.status === "merged" || instruction.status === "rejected") {
        await appendInstructionReceipt(tx, project, op, instruction.publicId, instruction.status);
    }
}

export async function appendInstructionReceipt(
    tx: DatabaseTransaction,
    project: Pick<typeof projects.$inferSelect, "id" | "publicId">,
    op: Pick<Operation, "id" | "publicId">,
    instructionPublicId: string,
    status: "merged" | "rejected" | "deferred_after_commit" | "cancelled",
) {
    const [row] = await tx
        .select({
            conversationId: conversations.id,
            conversationPublicId: conversations.publicId,
        })
        .from(operationInstructions)
        .innerJoin(conversations, eq(conversations.id, operationInstructions.conversationId))
        .where(
            and(
                eq(operationInstructions.publicId, instructionPublicId),
                eq(operationInstructions.operationId, op.id),
            ),
        )
        .limit(1);
    if (!row) return;
    const content =
        status === "merged"
            ? "补充指令已纳入当前执行范围，将按更新后的要求继续并重新验证。"
            : status === "deferred_after_commit"
              ? "正式交付已先完成，该补充指令已保留但未并入本版本。"
              : status === "cancelled"
                ? "该任务已结束且未产生正式交付版本，补充指令未并入执行。"
                : "补充指令的范围变更未获批准，已维持原确认范围继续。";
    await appendAssistantMessage(tx, {
        projectId: project.id,
        projectPublicId: project.publicId,
        operationId: op.id,
        operationPublicId: op.publicId,
        conversationId: row.conversationId,
        conversationPublicId: row.conversationPublicId,
        type: "chat",
        content,
        metadata: { kind: "instruction_status_receipt" },
    });
}

async function supersedeUnpublishedInteraction(tx: DatabaseTransaction, op: Operation, now: Date) {
    await tx
        .update(operationInteractions)
        .set({ status: "superseded", resolvedAt: now, updatedAt: now })
        .where(
            and(
                eq(operationInteractions.operationId, op.id),
                eq(operationInteractions.blockingScope, "operation"),
                eq(operationInteractions.status, "pending"),
            ),
        );
}

export async function hasInstructionsToEvaluate(
    db: AppDatabase,
    operationId: bigint,
): Promise<boolean> {
    const [pending] = await db
        .select({ id: operationInstructions.id })
        .from(operationInstructions)
        .where(
            and(
                eq(operationInstructions.operationId, operationId),
                inArray(operationInstructions.status, ["pending", "evaluating"]),
            ),
        )
        .limit(1);
    return Boolean(pending);
}

async function evaluateNext(db: AppDatabase, ctx: LoadedOpContext, point: InstructionSafePoint) {
    return db.transaction(async (tx) => {
        const { project, op } = await lockInstructionScope(tx, ctx);
        if (op.status !== "running" && op.status !== "preparing") {
            return { kind: "stopped" } as const;
        }
        const candidate = await nextInstruction(tx, op);
        if (!candidate) return { kind: "empty" } as const;
        if (point.executionId !== undefined)
            await assertExecutionFence(tx, op.id, point.executionId);

        const { instruction, message } = candidate;
        await tx
            .update(operationInstructions)
            .set({ status: "evaluating", updatedAt: new Date() })
            .where(eq(operationInstructions.id, instruction.id));
        if (!(await isWithinAuthorizedScope(tx, ctx, op, message))) {
            return { kind: "confirmation", instruction, content: message.content } as const;
        }

        const now = new Date();
        await supersedeUnpublishedInteraction(tx, op, now);
        const inputRevision = await advanceInstructionRevision(tx, op, now, point.taskId);
        const patch = {
            status: "merged",
            scopeDecision: "in_scope",
            appliedInputRevision: inputRevision,
        };
        await tx
            .update(operationInstructions)
            .set({ ...patch, updatedAt: now })
            .where(eq(operationInstructions.id, instruction.id));
        await emitInstructionStatus(tx, project, op, { publicId: instruction.publicId, ...patch });
        return { kind: "merged", inputRevision, content: message.content } as const;
    });
}

async function requestScopeConfirmation(
    db: AppDatabase,
    ctx: LoadedOpContext,
    point: InstructionSafePoint,
    candidate: Extract<Awaited<ReturnType<typeof evaluateNext>>, { kind: "confirmation" }>,
) {
    await point.beforeScopeWait?.();
    return db.transaction(async (tx) => {
        const { project, op } = await lockInstructionScope(tx, ctx);
        if (op.status !== "running" && op.status !== "preparing") return false;
        if (point.executionId !== undefined)
            await assertExecutionFence(tx, op.id, point.executionId);
        const current = await nextInstruction(tx, op);
        if (
            current?.instruction.id !== candidate.instruction.id ||
            current.instruction.status !== "evaluating"
        ) {
            throw new ExecutionLeaseLost();
        }
        const now = new Date();
        await supersedeUnpublishedInteraction(tx, op, now);
        const interaction = await insertScopeInteraction(
            tx,
            op,
            candidate.instruction,
            candidate.content,
        );
        const patch = { status: "awaiting_confirmation", scopeDecision: "out_of_scope" };
        await tx
            .update(operationInstructions)
            .set({ ...patch, interactionId: interaction.id, updatedAt: now })
            .where(eq(operationInstructions.id, candidate.instruction.id));
        await tx
            .update(projectOperations)
            .set({ status: "waiting_for_user", budgetSnapshot: closeRunClock(now), updatedAt: now })
            .where(eq(projectOperations.id, op.id));
        await emitInstructionStatus(tx, project, op, {
            publicId: candidate.instruction.publicId,
            ...patch,
            appliedInputRevision: null,
        });
        await emitScopeWait(tx, project, op, interaction);
        return true;
    });
}

async function insertScopeInteraction(
    tx: DatabaseTransaction,
    op: Operation,
    instruction: Instruction,
    content: string,
) {
    const [run] = await tx
        .select({ plan: agentRuns.approvedPlanArtifactId })
        .from(agentRuns)
        .where(eq(agentRuns.operationId, op.id));
    const [interaction] = await tx
        .insert(operationInteractions)
        .values({
            publicId: nanoid(21),
            projectId: op.projectId,
            operationId: op.id,
            kind: "scope_change_confirmation",
            blockingScope: "operation",
            promptPayload: { summary: content },
            bindingSnapshot: {
                instructionId: instruction.publicId,
                inputRevision: op.inputRevision,
                approvedPlanArtifactId: run?.plan?.toString() ?? null,
                baseVersionId: op.baseVersionId?.toString() ?? null,
                expectedCurrentVersionId: op.expectedCurrentVersionId?.toString() ?? null,
            },
        })
        .returning();
    return interaction!;
}

async function emitScopeWait(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: Operation,
    interaction: typeof operationInteractions.$inferSelect,
) {
    const event = {
        projectId: project.id,
        projectPublicId: project.publicId,
        operationId: op.id,
        operationPublicId: op.publicId,
        visibility: "user" as const,
    };
    await appendOperationEvent(tx, {
        ...event,
        eventType: "interaction.requested",
        payload: {
            operationId: op.publicId,
            interactionId: interaction.publicId,
            kind: interaction.kind,
            blockingScope: interaction.blockingScope,
            status: interaction.status,
            promptPayload: interaction.promptPayload,
        },
    });
    await appendOperationEvent(tx, {
        ...event,
        eventType: "operation.status_changed",
        payload: {
            operationId: op.publicId,
            kind: op.kind,
            status: "waiting_for_user",
            phase: op.phase,
        },
    });
}

export async function processInstructionSafePoint(
    db: AppDatabase,
    ctx: LoadedOpContext,
    point: InstructionSafePoint,
) {
    if (!(await hasInstructionsToEvaluate(db, ctx.operation.id))) {
        return { stopped: false, steerMessages: [] };
    }
    const outcome = await evaluateNext(db, ctx, point);
    switch (outcome.kind) {
        case "empty":
            return { stopped: false, steerMessages: [] };
        case "stopped":
            return { stopped: true, steerMessages: [] };
        case "merged":
            ctx.operation.inputRevision = outcome.inputRevision;
            return { stopped: false, steerMessages: [outcome.content] };
        case "confirmation": {
            const scopeWaiting = await requestScopeConfirmation(db, ctx, point, outcome);
            return { stopped: true, steerMessages: [], scopeWaiting };
        }
    }
}
