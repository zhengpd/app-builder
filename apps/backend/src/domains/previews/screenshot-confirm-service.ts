import { and, eq, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
    assets,
    operationInteractions,
    projectOperations,
    projects,
} from "../../infrastructure/db/schema/index.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import type { ObjectStore } from "../../infrastructure/storage/local-object-store.js";
import { AppError } from "../errors.js";

interface ConfirmScreenshotInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId: string;
    operationPublicId: string;
    data: Buffer;
    digest: string;
}

async function lockScreenshotOperation(tx: DatabaseTransaction, input: ConfirmScreenshotInput) {
    const [project] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(
            and(
                eq(projects.publicId, input.projectPublicId),
                eq(projects.workspaceId, input.workspaceId),
                isNull(projects.deletedAt),
            ),
        )
        .for("update");
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    const [operation] = await tx
        .select({ id: projectOperations.id })
        .from(projectOperations)
        .where(
            and(
                eq(projectOperations.publicId, input.operationPublicId),
                eq(projectOperations.projectId, project.id),
            ),
        )
        .for("update");
    if (!operation) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Operation not found" });
    }
    return { projectId: project.id, operationId: operation.id };
}

export async function confirmPreviewScreenshot(
    tx: DatabaseTransaction,
    objectStore: ObjectStore,
    input: ConfirmScreenshotInput,
) {
    const { projectId, operationId } = await lockScreenshotOperation(tx, input);
    const storageKey = await objectStore.put(input.data, "assets");
    const assetId = nanoid(21);
    const interactionId = nanoid(21);
    try {
        await tx.insert(assets).values({
            publicId: assetId,
            projectId,
            workspaceId: input.workspaceId,
            uploadedByUserId: input.userId,
            source: "preview_screenshot",
            mimeType: "image/png",
            originalFilename: "preview-screenshot.png",
            sizeBytes: BigInt(input.data.length),
            sha256: input.digest,
            storageKey,
            status: "ready",
        });
        await tx.insert(operationInteractions).values({
            publicId: interactionId,
            projectId,
            operationId,
            kind: "screenshot_confirmation",
            blockingScope: "operation",
            status: "answered",
            promptPayload: {},
            bindingSnapshot: { screenshot_digest: input.digest },
            decisionPayload: { decision: "approve", asset_id: assetId },
            answeredByUserId: input.userId,
            resolvedAt: new Date(),
        });
    } catch (error) {
        await objectStore.remove(storageKey);
        throw error;
    }
    return { assetId, interactionId };
}
