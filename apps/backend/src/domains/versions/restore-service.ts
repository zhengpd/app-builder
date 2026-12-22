import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    applicationDataGenerations,
    applicationEnvironments,
    outboxEvents,
    projectOperations,
    projectRestores,
    projectVersions,
    projects,
} from "../../infrastructure/db/schema/index.js";
import { AppError } from "../errors.js";
import { appendOperationEvent } from "../operations/operation-service.js";

export interface IndependentRestoreInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    sourceVersionPublicId: string;
    expectedCurrentVersionPublicId: string | null;
}

async function validateRestoreTargets(tx: DatabaseTransaction, input: IndependentRestoreInput) {
    const [project] = await tx
        .select()
        .from(projects)
        .where(
            and(
                eq(projects.publicId, input.projectPublicId),
                eq(projects.workspaceId, input.workspaceId),
            ),
        )
        .for("update");
    if (!project || project.status !== "active") {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const [sourceVer] = await tx
        .select()
        .from(projectVersions)
        .where(
            and(
                eq(projectVersions.projectId, project.id),
                eq(projectVersions.publicId, input.sourceVersionPublicId),
            ),
        )
        .limit(1);
    if (!sourceVer) {
        throw new AppError({
            statusCode: 404,
            code: "NOT_FOUND",
            message: "Source version not found",
        });
    }
    const currentVerPubId = project.currentVersionId
        ? ((
              await tx
                  .select({ publicId: projectVersions.publicId })
                  .from(projectVersions)
                  .where(eq(projectVersions.id, project.currentVersionId))
                  .limit(1)
          )[0]?.publicId ?? null)
        : null;
    if (currentVerPubId !== input.expectedCurrentVersionPublicId) {
        throw new AppError({
            statusCode: 409,
            code: "BASE_VERSION_STALE",
            message: "Project current version changed before restore",
        });
    }
    return { project, sourceVer };
}

export async function createIndependentRestore(db: AppDatabase, input: IndependentRestoreInput) {
    return db.transaction(async (tx) => {
        const { project, sourceVer } = await validateRestoreTargets(tx, input);
        const [op] = await tx
            .insert(projectOperations)
            .values({
                publicId: nanoid(21),
                projectId: project.id,
                initiatedByUserId: input.userId,
                kind: "restore",
                status: "queued",
                baseVersionId: sourceVer.id,
                expectedCurrentVersionId: project.currentVersionId,
            })
            .returning();
        await tx.insert(projectRestores).values({
            operationId: op!.id,
            projectId: project.id,
            sourceVersionId: sourceVer.id,
        });
        await appendOperationEvent(tx, {
            projectId: project.id,
            projectPublicId: project.publicId,
            operationId: op!.id,
            operationPublicId: op!.publicId,
            eventType: "operation.status_changed",
            visibility: "user",
            payload: { operationId: op!.publicId, kind: "restore", status: "queued", phase: null },
        });
        await tx.insert(outboxEvents).values({
            eventId: nanoid(24),
            aggregateType: "project_operation",
            aggregateId: op!.id,
            topic: "queue:background",
            eventType: "restore.queued",
            payload: { projectPublicId: project.publicId, operationPublicId: op!.publicId },
        });
        return { operationId: op!.publicId, status: op!.status };
    });
}

export async function createHistoricalPreviewEnvironment(
    db: AppDatabase | DatabaseTransaction,
    input: { projectId: bigint; versionId: bigint; ttlMs?: number },
) {
    const expiresAt = new Date(Date.now() + (input.ttlMs ?? 2 * 60 * 60 * 1000));
    return db.transaction(async (tx) => {
        const [envRow] = await tx
            .insert(applicationEnvironments)
            .values({
                publicId: nanoid(21),
                projectId: input.projectId,
                kind: "historical_preview",
                status: "ready",
                activeVersionId: input.versionId,
                expiresAt,
            })
            .returning();
        const [genRow] = await tx
            .insert(applicationDataGenerations)
            .values({
                environmentId: envRow!.id,
                generationNumber: 1n,
                storageKey: `hist-demo-${nanoid(16)}`,
                schemaVersion: "demo",
                status: "ready",
            })
            .returning();
        await tx
            .update(applicationEnvironments)
            .set({ activeDataGenerationId: genRow!.id })
            .where(eq(applicationEnvironments.id, envRow!.id));
        return { environmentId: envRow!.publicId, dataGenerationId: Number(genRow!.id), expiresAt };
    });
}
