import { and, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type {
    InstructionDeliveryMode,
    OperationKind,
    OperationStatus,
} from "@app-builder/contracts";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    agentRuns,
    conversations,
    messages,
    operationInstructions,
    operationInteractions,
    projectOperations,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { AppError } from "../errors.js";
import { canTransitionOperation, isTerminalOperationStatus } from "./state-machine.js";
import { appendOperationEvent } from "./operation-service.js";

export interface ControlOperationInput {
    workspaceId: bigint;
    projectPublicId: string;
    operationPublicId: string;
    action: "interrupt" | "resume" | "stop";
}

export interface AppendInstructionInput {
    workspaceId: bigint;
    projectPublicId: string;
    operationPublicId: string;
    content: string;
    clientSubmitId: string;
    deliveryMode: InstructionDeliveryMode;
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
    if (!project) {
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

export async function controlProjectOperation(db: AppDatabase, input: ControlOperationInput) {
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
        const now = new Date();
        await tx
            .update(projectOperations)
            .set({
                status: targetStatus,
                ...(input.action === "stop" ? { cancellationRequestedAt: now } : {}),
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
            payload: {
                operationId: op.publicId,
                kind: op.kind,
                status: targetStatus,
                phase: op.phase,
            },
        });
        return { id: op.publicId, status: targetStatus };
    });
}

async function allocateInstructionMessageId(
    tx: DatabaseTransaction,
    projectId: bigint,
    conversationId: bigint,
    operationId: bigint,
    content: string,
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
            content,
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
        input.content,
    );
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

export async function appendOperationInstruction(db: AppDatabase, input: AppendInstructionInput) {
    return db.transaction(async (tx) => {
        const { project, op } = await lockProjectAndOperation(
            tx,
            input.workspaceId,
            input.projectPublicId,
            input.operationPublicId,
        );
        if (isTerminalOperationStatus(op.status as OperationStatus)) {
            throw new AppError({
                statusCode: 409,
                code: "VALIDATION_ERROR",
                message: "Operation is not active",
            });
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

export async function respondToOperationInteraction(
    db: AppDatabase,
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
        if (op.status === "waiting_for_user" && nextStatus === "answered") {
            await tx
                .update(projectOperations)
                .set({ status: "preparing", updatedAt: now })
                .where(eq(projectOperations.id, op.id));
        }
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
