import path from "node:path";
import { and, eq } from "drizzle-orm";
import type { DatabaseExecutor } from "../../infrastructure/db/tx.js";
import { assets, projectVersionAssets } from "../../infrastructure/db/schema/index.js";
import { createLocalObjectStore } from "../../infrastructure/storage/local-object-store.js";
import { AppError } from "../errors.js";

function normalizeSafeAppPath(raw: string): string {
    const normalized = path.posix.normalize(raw.replaceAll("\\", "/")).replace(/^\/+/, "");
    if (
        !normalized ||
        normalized === "." ||
        normalized.startsWith("../") ||
        normalized.includes("/../")
    ) {
        throw new AppError({
            statusCode: 500,
            code: "INTERNAL_ERROR",
            message: `Invalid runtime asset path in version manifest: ${raw}`,
        });
    }
    return normalized;
}

export async function attachRuntimeAssetsToExport(
    db: DatabaseExecutor,
    dataRoot: string,
    projectId: bigint,
    versionId: bigint,
    baseFiles: Readonly<Record<string, string>>,
): Promise<Record<string, string | Buffer>> {
    const zipFiles: Record<string, string | Buffer> = { ...baseFiles };
    const runtimeAssets = await db
        .select({
            appPath: projectVersionAssets.appPath,
            storageKey: assets.storageKey,
            publicId: assets.publicId,
        })
        .from(projectVersionAssets)
        .innerJoin(assets, eq(assets.id, projectVersionAssets.assetId))
        .where(
            and(
                eq(projectVersionAssets.projectId, projectId),
                eq(projectVersionAssets.versionId, versionId),
                eq(projectVersionAssets.isRequiredForRuntime, true),
            ),
        );
    if (runtimeAssets.length === 0) return zipFiles;
    const objectStore = createLocalObjectStore(dataRoot);
    for (const item of runtimeAssets) {
        if (!item.appPath) continue;
        const rel = normalizeSafeAppPath(item.appPath);
        try {
            zipFiles[rel] = await objectStore.get(item.storageKey);
        } catch {
            throw new AppError({
                statusCode: 500,
                code: "INTERNAL_ERROR",
                message: `Required runtime asset ${item.publicId} is missing from storage.`,
            });
        }
    }
    return zipFiles;
}
