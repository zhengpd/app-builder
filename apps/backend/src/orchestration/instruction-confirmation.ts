import { and, eq } from "drizzle-orm";
import { AppError } from "../domains/errors.js";
import {
    agentRuns,
    operationInstructions,
    operationInteractions,
    projectOperations,
    projects,
} from "../infrastructure/db/schema/index.js";
import type { DatabaseTransaction } from "../infrastructure/db/tx.js";
import { advanceInstructionRevision } from "./instruction-revisions.js";
import { emitInstructionStatus } from "./instruction-scope.js";

export async function validateScopeResponse(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: typeof projectOperations.$inferSelect,
    interaction: typeof operationInteractions.$inferSelect,
    decision: "approve" | "reject" | "answer",
) {
    if (decision === "answer") {
        throw new AppError({
            statusCode: 400,
            code: "VALIDATION_ERROR",
            message: "A scope change requires explicit approval or rejection.",
        });
    }
    const binding = interaction.bindingSnapshot as Record<string, unknown>;
    const [run] = await tx
        .select({ plan: agentRuns.approvedPlanArtifactId })
        .from(agentRuns)
        .where(eq(agentRuns.operationId, op.id));
    const currentVersion = project.currentVersionId?.toString() ?? null;
    if (
        !run ||
        op.status !== "waiting_for_user" ||
        binding.inputRevision !== op.inputRevision ||
        binding.baseVersionId !== (op.baseVersionId?.toString() ?? null) ||
        binding.approvedPlanArtifactId !== (run.plan?.toString() ?? null) ||
        (typeof binding.instructionId === "string"
            ? binding.expectedCurrentVersionId !== currentVersion ||
              op.expectedCurrentVersionId !== project.currentVersionId
            : binding.currentVersionId !== currentVersion ||
              typeof binding.reasonDigest !== "string")
    ) {
        throw invalidScopeBinding();
    }
    return typeof binding.instructionId === "string" ? binding.instructionId : null;
}

function invalidScopeBinding(): AppError {
    return new AppError({
        statusCode: 409,
        code: "VALIDATION_ERROR",
        message: "The scope confirmation no longer matches the operation.",
    });
}

export async function applyInstructionScopeResponse(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: typeof projectOperations.$inferSelect,
    interaction: typeof operationInteractions.$inferSelect,
    instructionPublicId: string,
    approved: boolean,
    now: Date,
) {
    const [instruction] = await tx
        .select()
        .from(operationInstructions)
        .where(
            and(
                eq(operationInstructions.publicId, instructionPublicId),
                eq(operationInstructions.operationId, op.id),
                eq(operationInstructions.interactionId, interaction.id),
                eq(operationInstructions.status, "awaiting_confirmation"),
            ),
        )
        .for("update");
    if (!instruction) throw invalidScopeBinding();
    const appliedInputRevision = approved ? await advanceInstructionRevision(tx, op, now) : null;
    const patch = { status: approved ? "merged" : "rejected", appliedInputRevision };
    await tx
        .update(operationInstructions)
        .set({ ...patch, updatedAt: now })
        .where(eq(operationInstructions.id, instruction.id));
    await emitInstructionStatus(tx, project, op, { ...instruction, ...patch });
}
