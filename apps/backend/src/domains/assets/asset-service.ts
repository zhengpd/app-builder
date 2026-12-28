import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import { assets, projects } from "../../infrastructure/db/schema/index.js";
import {
    detectAllowedImageMime,
    detectAllowedVideoMime,
    sha256Hex,
} from "../../infrastructure/crypto.js";
import type { ObjectStore } from "../../infrastructure/storage/local-object-store.js";
import { ProviderRequestError } from "../../agents/model-gateway.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import { AppError } from "../errors.js";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

async function resolveOptionalProjectId(
    db: AppDatabase,
    workspaceId: bigint,
    projectPublicId?: string,
): Promise<bigint | null> {
    if (!projectPublicId) {
        return null;
    }
    const [project] = await db
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.publicId, projectPublicId), eq(projects.workspaceId, workspaceId)))
        .limit(1);
    if (!project) {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Project not found" });
    }
    return project.id;
}

export interface UploadAssetInput {
    workspaceId: bigint;
    userId: bigint;
    projectPublicId?: string;
    originalFilename: string;
    data: Buffer;
}

export async function uploadWorkspaceAsset(
    db: AppDatabase,
    objectStore: ObjectStore,
    input: UploadAssetInput,
) {
    if (input.data.length === 0 || input.data.length > MAX_UPLOAD_BYTES) {
        throw new AppError({
            statusCode: 400,
            code: "VALIDATION_ERROR",
            message: "Asset size must be between 1 byte and 10 MB",
        });
    }
    const detectedMime = detectAllowedImageMime(input.data);
    if (!detectedMime) {
        throw new AppError({
            statusCode: 400,
            code: "VALIDATION_ERROR",
            message: "Unsupported or spoofed image file format",
        });
    }

    const projectId = await resolveOptionalProjectId(db, input.workspaceId, input.projectPublicId);
    const storageKey = await objectStore.put(input.data, "assets");
    const [asset] = await db
        .insert(assets)
        .values({
            publicId: nanoid(21),
            workspaceId: input.workspaceId,
            projectId,
            uploadedByUserId: input.userId,
            source: "user_upload",
            mimeType: detectedMime,
            originalFilename: input.originalFilename.slice(0, 200),
            sizeBytes: BigInt(input.data.length),
            sha256: sha256Hex(input.data),
            storageKey,
            status: "ready",
        })
        .returning();

    return {
        id: asset!.publicId,
        mimeType: asset!.mimeType,
        sizeBytes: Number(asset!.sizeBytes),
        originalFilename: asset!.originalFilename,
    };
}

export async function readOwnedAsset(
    db: AppDatabase,
    objectStore: ObjectStore,
    workspaceId: bigint,
    assetPublicId: string,
): Promise<{ mimeType: string; data: Buffer }> {
    const asset = await findOwnedReadyAsset(db, workspaceId, assetPublicId);
    const data = await objectStore.get(asset.storageKey);
    return { mimeType: asset.mimeType, data };
}

export async function findOwnedReadyAsset(
    db: AppDatabase,
    workspaceId: bigint,
    assetPublicId: string,
) {
    const [asset] = await db
        .select()
        .from(assets)
        .where(and(eq(assets.publicId, assetPublicId), eq(assets.workspaceId, workspaceId)))
        .limit(1);

    if (!asset || asset.status !== "ready") {
        throw new AppError({ statusCode: 404, code: "NOT_FOUND", message: "Asset not found" });
    }
    return asset;
}

export interface InsertGeneratedVideoAssetInput {
    readonly workspaceId: bigint;
    readonly projectId: bigint;
    readonly createdByUserId: bigint;
    readonly originalFilename: string;
    readonly storageKey: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly headerBytes: Buffer;
}

export function validateVideoHeaderBytes(headerBytes: Buffer): "video/mp4" | "video/webm" {
    const mime = detectAllowedVideoMime(headerBytes);
    if (!mime) {
        throw new ProviderRequestError({
            retryable: false,
            requestDispatched: true,
            operationErrorCode: "VIDEO_GENERATION_FAILED",
            message: "Generated video failed magic-byte format validation.",
        });
    }
    return mime;
}

export async function insertGeneratedVideoAssetTx(
    tx: DatabaseTransaction,
    input: InsertGeneratedVideoAssetInput,
) {
    const detectedMime = validateVideoHeaderBytes(input.headerBytes);
    if (input.sizeBytes <= 0) {
        throw new ProviderRequestError({
            retryable: false,
            requestDispatched: true,
            operationErrorCode: "VIDEO_GENERATION_FAILED",
            message: "Generated video payload is empty.",
        });
    }
    const [asset] = await tx
        .insert(assets)
        .values({
            publicId: nanoid(21),
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            uploadedByUserId: input.createdByUserId,
            source: "generated_asset",
            mimeType: detectedMime,
            originalFilename: input.originalFilename.slice(0, 200),
            sizeBytes: BigInt(input.sizeBytes),
            sha256: input.sha256,
            storageKey: input.storageKey,
            status: "ready",
        })
        .returning();

    return {
        id: asset!.id,
        publicId: asset!.publicId,
        mimeType: asset!.mimeType,
        sizeBytes: Number(asset!.sizeBytes),
        sha256: input.sha256,
        storageKey: input.storageKey,
    };
}

export interface InsertGeneratedAssetInput {
    readonly workspaceId: bigint;
    readonly projectId: bigint;
    readonly createdByUserId: bigint;
    readonly originalFilename: string;
    readonly storageKey: string;
    readonly data: Buffer;
}

export function validateGeneratedImageBuffer(data: Buffer): string {
    if (data.length === 0 || data.length > MAX_UPLOAD_BYTES) {
        throw new ProviderRequestError({
            retryable: false,
            requestDispatched: true,
            operationErrorCode: "IMAGE_GENERATION_FAILED",
            message: "Generated image size must be between 1 byte and 10 MB",
        });
    }
    const detectedMime = detectAllowedImageMime(data);
    if (!detectedMime) {
        throw new ProviderRequestError({
            retryable: false,
            requestDispatched: true,
            operationErrorCode: "IMAGE_GENERATION_FAILED",
            message: "Generated image failed format validation",
        });
    }
    return detectedMime;
}

export async function insertGeneratedAssetTx(
    tx: DatabaseTransaction,
    input: InsertGeneratedAssetInput,
) {
    const detectedMime = validateGeneratedImageBuffer(input.data);
    const digest = sha256Hex(input.data);
    const [asset] = await tx
        .insert(assets)
        .values({
            publicId: nanoid(21),
            workspaceId: input.workspaceId,
            projectId: input.projectId,
            uploadedByUserId: input.createdByUserId,
            source: "generated_asset",
            mimeType: detectedMime,
            originalFilename: input.originalFilename.slice(0, 200),
            sizeBytes: BigInt(input.data.length),
            sha256: digest,
            storageKey: input.storageKey,
            status: "ready",
        })
        .returning();

    return {
        id: asset!.id,
        publicId: asset!.publicId,
        mimeType: asset!.mimeType,
        sizeBytes: Number(asset!.sizeBytes),
        sha256: digest,
        storageKey: input.storageKey,
    };
}
