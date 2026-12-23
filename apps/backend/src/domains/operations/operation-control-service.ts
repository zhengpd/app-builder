import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type {
    InstructionDeliveryMode,
    OperationKind,
    OperationStatus,
} from "@app-builder/contracts";
import type { z } from "zod";
import type { appendInstructionRequestSchema } from "@app-builder/contracts";
import type { DatabaseExecutor, DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    agentRuns,
    agentToolCalls,
    assets,
    messageAssets,
    conversations,
    messages,
    operationInstructions,
    operationInteractions,
    outboxEvents,
    projectOperations,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { AppError } from "../errors.js";
import { canTransitionOperation, isTerminalOperationStatus } from "./state-machine.js";
import { publicVersionId } from "./operation-detail-service.js";
import { appendOperationEvent } from "./operation-service.js";
import { closeRunClock } from "../../orchestration/run-budget.js";
import { OPERATION_CONTROL_TOPIC } from "../../orchestration/operation-control-channel.js";

export interface ControlOperationInput {
    workspaceId: bigint;
    projectPublicId: string;
    operationPublicId: string;
    action: "interrupt" | "resume" | "stop";
}

type InstructionRequest = z.infer<typeof appendInstructionRequestSchema>;

export interface AppendInstructionInput {
    workspaceId: bigint;
    projectPublicId: string;
    operationPublicId: string;
    content: string;
    clientSubmitId: string;
    deliveryMode: InstructionDeliveryMode;
    resumeIfPaused?: boolean;
    assets?: InstructionRequest["assets"];
    visualEditRef?: InstructionRequest["visualEditRef"];
}

export interface RespondInteractionInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    operationPublicId: string;
    interactionPublicId: string;
    decision: "approve" | "reject" | "answer";
    payload: Record<string, unknown>;
}

async function lockProjectAndOperation(
    tx: DatabaseTransaction,
    workspaceId: bigint,
    projectPublicId: string,
    operationPublicId: string,
) {
    const [project] = await tx
        .select()
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .for("update");
    if (!project || project.status !== "active") {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const [op] = await tx
        .select()
        .from(projectOperations)
        .where(
            and(
                eq(projectOperations.projectId, project.id),
                eq(projectOperations.publicId, operationPublicId),
            ),
        )
        .for("update");
    if (!op) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Operation not found" });
    }
    return { project, op };
}

const CONTROL_TARGET_STATUS: Record<ControlOperationInput["action"], OperationStatus> = {
    interrupt: "pausing",
    resume: "preparing",
    stop: "cancelling",
};

export async function controlProjectOperation(db: DatabaseExecutor, input: ControlOperationInput) {
    const targetStatus = CONTROL_TARGET_STATUS[input.action];
    return db.transaction(async (tx) => {
        const { project, op } = await lockProjectAndOperation(
            tx,
            input.workspaceId,
            input.projectPublicId,
            input.operationPublicId,
        );
        const current = op.status as OperationStatus;
        if (
            input.action === "stop" &&
            (current === "cancelling" || isTerminalOperationStatus(current))
        ) {
            return { id: op.publicId, status: op.status };
        }
        if (!canTransitionOperation(current, targetStatus, op.kind as OperationKind)) {
            throw new AppError({
                statusCode: 409,
                code: "VALIDATION_ERROR",
                message: `Cannot ${input.action} operation in ${current} state`,
            });
        }
        if (input.action === "resume") {
            await assertCanResume(tx, project, op);
        }
        await updateOperationControl(tx, project, op, targetStatus);
        return { id: op.publicId, status: targetStatus };
    });
}

async function assertCanResume(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: typeof projectOperations.$inferSelect,
) {
    if (op.finishedAt || op.status !== "paused") {
        throw new AppError({
            statusCode: 409,
            code: "PROJECT_WRITE_LOCKED",
            message: "Operation is not paused with project write ownership",
        });
    }
    if (op.expectedCurrentVersionId !== project.currentVersionId) {
        throw new AppError({
            statusCode: 409,
            code: "BASE_VERSION_STALE",
            message: "Project current version changed",
        });
    }
    const [unknown] = await tx
        .select({ id: agentToolCalls.id })
        .from(agentToolCalls)
        .where(
            and(
                eq(agentToolCalls.operationId, op.id),
                ne(agentToolCalls.sideEffectLevel, "read_only"),
                inArray(agentToolCalls.status, ["running", "unknown"]),
            ),
        )
        .limit(1);
    if (unknown) {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: "Unresolved tool calls must be reconciled before resuming",
        });
    }
}

async function enqueueOperationExecution(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: typeof projectOperations.$inferSelect,
): Promise<void> {
    await tx.insert(outboxEvents).values({
        eventId: nanoid(24),
        aggregateType: "project_operation",
        aggregateId: op.id,
        topic: "queue:agent-execution",
        eventType: "operation.resumed",
        payload: { projectPublicId: project.publicId, operationPublicId: op.publicId },
    });
}

async function updateOperationControl(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: typeof projectOperations.$inferSelect,
    status: OperationStatus,
) {
    const now = new Date();
    await tx
        .update(projectOperations)
        .set({
            status,
            ...(status === "cancelling" ? { cancellationRequestedAt: now } : {}),
            ...(status === "cancelled" ? { finishedAt: now } : {}),
            ...(status === "pausing" || status === "cancelling" || status === "cancelled"
                ? { budgetSnapshot: closeRunClock(now) }
                : {}),
            updatedAt: now,
        })
        .where(eq(projectOperations.id, op.id));
    await appendOperationEvent(tx, {
        projectId: project.id,
        projectPublicId: project.publicId,
        operationId: op.id,
        operationPublicId: op.publicId,
        eventType: "operation.status_changed",
        visibility: "user",
        payload: { operationId: op.publicId, kind: op.kind, status, phase: op.phase },
    });
    if (status === "pausing" || status === "cancelling") {
        await tx.insert(outboxEvents).values({
            eventId: nanoid(24),
            aggregateType: "project_operation",
            aggregateId: op.id,
            topic: OPERATION_CONTROL_TOPIC,
            eventType: "operation.control_requested",
            payload: { operationPublicId: op.publicId, status },
        });
    }
    if (status === "preparing") {
        await enqueueOperationExecution(tx, project, op);
    }
}

async function bindInstructionAssets(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    messageId: bigint,
    submitted: InstructionRequest["assets"],
) {
    for (const [sortOrder, item] of submitted.entries()) {
        const [asset] = await tx
            .update(assets)
            .set({ projectId: project.id, updatedAt: new Date() })
            .where(
                and(
                    eq(assets.workspaceId, project.workspaceId),
                    eq(assets.publicId, item.assetId),
                    or(isNull(assets.projectId), eq(assets.projectId, project.id)),
                ),
            )
            .returning({ id: assets.id });
        if (!asset) {
            throw new AppError({
                statusCode: 404,
                code: "NOT_FOUND",
                message: "Instruction attachment not found",
            });
        }
        await tx.insert(messageAssets).values({
            messageId,
            assetId: asset.id,
            usageKind: item.usageKind,
            selectionMeta: item.selectionMeta ?? null,
            sortOrder,
        });
    }
}

async function allocateInstructionMessageId(
    tx: DatabaseTransaction,
    projectId: bigint,
    conversationId: bigint,
    operationId: bigint,
    input: AppendInstructionInput,
): Promise<bigint> {
    const [conv] = await tx
        .update(conversations)
        .set({
            nextMessageSequence: sql`${conversations.nextMessageSequence} + 1`,
            lastMessageAt: new Date(),
        })
        .where(eq(conversations.id, conversationId))
        .returning({ nextSeq: conversations.nextMessageSequence });
    const [msg] = await tx
        .insert(messages)
        .values({
            publicId: nanoid(21),
            projectId,
            conversationId,
            sequence: conv!.nextSeq - 1n,
            role: "user",
            type: "instruction_followup",
            content: input.content,
            clientMessageId: input.clientSubmitId,
            metadata: input.visualEditRef ? { visualEditRef: input.visualEditRef } : {},
            operationId,
        })
        .returning({ id: messages.id });
    return msg!.id;
}

async function insertInstructionMessage(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: typeof projectOperations.$inferSelect,
    input: AppendInstructionInput,
) {
    const [run] = await tx
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.operationId, op.id))
        .limit(1);
    if (!run) {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: "Operation does not support instructions",
        });
    }
    const messageId = await allocateInstructionMessageId(
        tx,
        project.id,
        run.conversationId,
        op.id,
        input,
    );
    await bindInstructionAssets(tx, project, messageId, input.assets ?? []);
    const [inst] = await tx
        .insert(operationInstructions)
        .values({
            publicId: nanoid(21),
            projectId: project.id,
            operationId: op.id,
            conversationId: run.conversationId,
            messageId,
            clientSubmitId: input.clientSubmitId,
            deliveryMode: input.deliveryMode,
            status: "pending",
        })
        .returning();
    return inst!;
}

async function assertActiveInstruction(
    tx: DatabaseTransaction,
    op: typeof projectOperations.$inferSelect,
    input: AppendInstructionInput,
) {
    if (
        op.finishedAt ||
        op.status === "cancelling" ||
        isTerminalOperationStatus(op.status as OperationStatus)
    ) {
        throw new AppError({
            statusCode: 409,
            code: "VALIDATION_ERROR",
            message: "Operation is not active",
        });
    }
    if (
        input.visualEditRef &&
        input.visualEditRef.versionId !== (await publicVersionId(tx, op.baseVersionId))
    ) {
        throw new AppError({
            statusCode: 409,
            code: "BASE_VERSION_STALE",
            message: "Visual Edit reference does not match the operation base version",
        });
    }
}

export async function appendOperationInstruction(
    db: DatabaseExecutor,
    input: AppendInstructionInput,
) {
    return db.transaction(async (tx) => {
        const { project, op } = await lockProjectAndOperation(
            tx,
            input.workspaceId,
            input.projectPublicId,
            input.operationPublicId,
        );
        await assertActiveInstruction(tx, op, input);
        const resume = input.resumeIfPaused && op.status === "paused";
        if (resume) {
            await assertCanResume(tx, project, op);
        }
        const inst = await insertInstructionMessage(tx, project, op, input);
        await appendOperationEvent(tx, {
            projectId: project.id,
            projectPublicId: project.publicId,
            operationId: op.id,
            operationPublicId: op.publicId,
            eventType: "instruction.appended",
            visibility: "user",
            payload: {
                operationId: op.publicId,
                instructionId: inst.publicId,
                status: inst.status,
            },
        });
        if (resume) {
            await updateOperationControl(tx, project, op, "preparing");
        }
        return { id: inst.publicId, status: inst.status, deliveryMode: inst.deliveryMode };
    });
}

async function lockPendingInteraction(
    tx: DatabaseTransaction,
    operationId: bigint,
    interactionPublicId: string,
    now: Date,
) {
    const [interaction] = await tx
        .select()
        .from(operationInteractions)
        .where(
            and(
                eq(operationInteractions.operationId, operationId),
                eq(operationInteractions.publicId, interactionPublicId),
            ),
        )
        .for("update");
    if (!interaction) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Interaction not found",
        });
    }
    if (interaction.status !== "pending") {
        throw new AppError({
            statusCode: 409,
            code: "INTERACTION_ALREADY_RESOLVED",
            message: "Interaction has already been resolved",
        });
    }
    if (interaction.expiresAt && interaction.expiresAt.getTime() <= now.getTime()) {
        await tx
            .update(operationInteractions)
            .set({ status: "expired", resolvedAt: now, updatedAt: now })
            .where(eq(operationInteractions.id, interaction.id));
        throw new AppError({
            statusCode: 409,
            code: "INTERACTION_EXPIRED",
            message: "Interaction card expired; please revalidate",
        });
    }
    return interaction;
}

const REJECTION_CLOSES_KINDS = new Set(["plan_approval", "delivery_approval"]);

async function applyInteractionOperationTransition(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: typeof projectOperations.$inferSelect,
    interactionKind: string,
    nextStatus: "answered" | "rejected",
    now: Date,
): Promise<void> {
    if (op.status !== "waiting_for_user") return;
    if (nextStatus === "answered") {
        await tx
            .update(projectOperations)
            .set({ status: "preparing", updatedAt: now })
            .where(eq(projectOperations.id, op.id));
        await enqueueOperationExecution(tx, project, op);
    } else if (REJECTION_CLOSES_KINDS.has(interactionKind)) {
        await updateOperationControl(tx, project, op, "cancelled");
    }
}

export async function respondToOperationInteraction(
    db: DatabaseExecutor,
    input: RespondInteractionInput,
) {
    const now = new Date();
    return db.transaction(async (tx) => {
        const { project, op } = await lockProjectAndOperation(
            tx,
            input.workspaceId,
            input.projectPublicId,
            input.operationPublicId,
        );
        const interaction = await lockPendingInteraction(tx, op.id, input.interactionPublicId, now);
        if (interaction.kind === "plan_approval" && input.decision === "answer") {
            throw new AppError({
                statusCode: 400,
                code: "VALIDATION_ERROR",
                message: "A plan approval requires an explicit approval or rejection.",
            });
        }
        if (
            interaction.kind === "plan_approval" &&
            input.decision !== "reject" &&
            project.currentVersionId !== op.baseVersionId
        ) {
            throw new AppError({
                statusCode: 409,
                code: "BASE_VERSION_STALE",
                message: "The project version changed. Revalidate the plan before approving it.",
            });
        }
        const nextStatus = input.decision === "reject" ? "rejected" : "answered";
        await tx
            .update(operationInteractions)
            .set({
                status: nextStatus,
                decisionPayload: { decision: input.decision, ...input.payload },
                answeredByUserId: input.userId,
                resolvedAt: now,
                updatedAt: now,
            })
            .where(eq(operationInteractions.id, interaction.id));
        await applyInteractionOperationTransition(
            tx,
            project,
            op,
            interaction.kind,
            nextStatus,
            now,
        );
        await appendOperationEvent(tx, {
            projectId: project.id,
            projectPublicId: project.publicId,
            operationId: op.id,
            operationPublicId: op.publicId,
            eventType: "interaction.resolved",
            visibility: "user",
            payload: {
                operationId: op.publicId,
                interactionId: interaction.publicId,
                status: nextStatus,
            },
        });
        return { id: interaction.publicId, status: nextStatus };
    });
}
