import { and, eq, inArray } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    artifacts,
    operationInteractions,
    outboxEvents,
    type projectOperations,
    type projects,
} from "../../infrastructure/db/schema/index.js";
import { recordInteractionMemory } from "./memory-service.js";
import { syncStructuredRequirements } from "./requirement-sync-service.js";

function extractPlanArtifactPublicId(
    interaction: typeof operationInteractions.$inferSelect,
): string | null {
    const binding = (interaction.bindingSnapshot ?? {}) as Record<string, unknown>;
    const prompt = (interaction.promptPayload ?? {}) as Record<string, unknown>;
    const candidate = binding.planArtifactId ?? binding.artifactId ?? prompt.artifactId;
    return typeof candidate === "string" && candidate.length > 0 ? candidate : null;
}

async function loadApprovedPlanArtifact(
    tx: DatabaseTransaction,
    projectId: bigint,
    interaction: typeof operationInteractions.$inferSelect,
) {
    const artifactPublicId = extractPlanArtifactPublicId(interaction);
    if (!artifactPublicId) return undefined;
    const [planArt] = await tx
        .select({
            id: artifacts.id,
            publicId: artifacts.publicId,
            contentJson: artifacts.contentJson,
        })
        .from(artifacts)
        .where(
            and(
                eq(artifacts.projectId, projectId),
                eq(artifacts.publicId, artifactPublicId),
                eq(artifacts.kind, "plan"),
            ),
        )
        .limit(1);
    return planArt;
}

async function syncApprovedPlanMemory(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: typeof projectOperations.$inferSelect,
    interaction: typeof operationInteractions.$inferSelect,
): Promise<void> {
    const planArt = await loadApprovedPlanArtifact(tx, project.id, interaction);
    const content = (planArt?.contentJson ?? interaction.promptPayload ?? {}) as {
        summary?: unknown;
        acceptanceCriteria?: unknown;
    };
    const summary = typeof content.summary === "string" ? content.summary : "";
    const criteria = Array.isArray(content.acceptanceCriteria)
        ? content.acceptanceCriteria.map((item) => String(item)).filter(Boolean)
        : [];
    await syncStructuredRequirements(tx, {
        projectId: project.id,
        baseVersionId: op.baseVersionId,
        introducedInOperationId: op.baseVersionId === null ? null : op.id,
        sourceType: "plan_approval",
        sourceRefId: planArt?.id ?? interaction.id,
        summary,
        acceptanceCriteria: criteria,
    });
    if (op.baseVersionId !== null) return;
    await tx.insert(outboxEvents).values({
        eventId: nanoid(24),
        aggregateType: "project_operation",
        aggregateId: op.id,
        topic: "queue:background",
        eventType: "memory.extract",
        payload: {
            projectPublicId: project.publicId,
            operationPublicId: op.publicId,
            triggerKind: "plan_approval",
            ...(planArt?.publicId ? { planArtifactPublicId: planArt.publicId } : {}),
        },
    });
}

export async function recordAnsweredInteractionMemory(
    tx: DatabaseTransaction,
    project: typeof projects.$inferSelect,
    op: typeof projectOperations.$inferSelect,
    interaction: typeof operationInteractions.$inferSelect,
    decisionPayload: Record<string, unknown>,
): Promise<void> {
    if (interaction.kind === "clarification" || interaction.kind === "external_api_downgrade") {
        // Post-V1 interaction memories are stamped onto the committed version at delivery time
        // so cancelled or restored operations never pollute op.baseVersionId.
        if (op.baseVersionId !== null) return;
        await recordInteractionMemory(tx, {
            projectId: project.id,
            versionId: null,
            interactionPublicId: interaction.publicId,
            operationPublicId: op.publicId,
            kind: interaction.kind,
            promptPayload: interaction.promptPayload,
            decisionPayload,
        });
        return;
    }
    if (interaction.kind === "plan_approval") {
        await syncApprovedPlanMemory(tx, project, op, interaction);
    }
}

export async function materializeCommittedOperationInteractionMemories(
    tx: DatabaseTransaction,
    input: {
        readonly projectId: bigint;
        readonly committedVersionId: bigint;
        readonly operationIds: readonly bigint[];
        readonly operationPublicId: string;
    },
): Promise<void> {
    if (input.operationIds.length === 0) return;
    const rows = await tx
        .select()
        .from(operationInteractions)
        .where(
            and(
                eq(operationInteractions.projectId, input.projectId),
                inArray(operationInteractions.operationId, [...input.operationIds]),
                eq(operationInteractions.status, "answered"),
                inArray(operationInteractions.kind, ["clarification", "external_api_downgrade"]),
            ),
        );
    for (const row of rows) {
        if (row.kind !== "clarification" && row.kind !== "external_api_downgrade") continue;
        await recordInteractionMemory(tx, {
            projectId: input.projectId,
            versionId: input.committedVersionId,
            interactionPublicId: row.publicId,
            operationPublicId: input.operationPublicId,
            kind: row.kind,
            promptPayload: row.promptPayload,
            decisionPayload: row.decisionPayload,
        });
    }
}
