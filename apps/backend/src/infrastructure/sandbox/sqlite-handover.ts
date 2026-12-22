import { copyFile, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { AppError } from "../../domains/errors.js";

export const HANDOVER_DISK_MULTIPLIER = 2.5;
export const HANDOVER_DISK_SAFETY_BUFFER_BYTES = 100 * 1024 * 1024;
export const DEFAULT_DRAIN_TIMEOUT_MS = 15_000;

export interface HandoverDiskCheckResult {
    readonly requiredBytes: number;
    readonly availableBytes: number;
    readonly currentSqliteBytes: number;
}

export function calculateRequiredHandoverBytes(currentSqliteBytes: number): number {
    return (
        Math.ceil(currentSqliteBytes * HANDOVER_DISK_MULTIPLIER) + HANDOVER_DISK_SAFETY_BUFFER_BYTES
    );
}

export function assertSufficientHandoverDiskSpace(
    availableBytes: number,
    currentSqliteBytes: number,
): HandoverDiskCheckResult {
    const requiredBytes = calculateRequiredHandoverBytes(currentSqliteBytes);
    if (availableBytes < requiredBytes) {
        throw new AppError({
            statusCode: 507,
            code: "INSUFFICIENT_DISK_SPACE",
            message: "Insufficient host disk space for SQLite version handover",
            retryable: true,
            details: {
                availableBytes,
                currentSqliteBytes,
                requiredBytes,
            },
        });
    }
    return { requiredBytes, availableBytes, currentSqliteBytes };
}

export interface GenerationWriteLatch {
    readonly generationId: string;
    readonly hasAcceptedWrites: boolean;
}

export function assertGenerationRollbackAllowed(
    current: GenerationWriteLatch,
    targetRetiredGenerationId: string,
): void {
    if (current.hasAcceptedWrites && current.generationId !== targetRetiredGenerationId) {
        throw new AppError({
            statusCode: 409,
            code: "BASE_VERSION_STALE",
            message:
                "Cannot roll back to retired SQLite data generation after new generation accepted writes",
            retryable: false,
            details: {
                currentGenerationId: current.generationId,
                targetRetiredGenerationId,
                hasAcceptedWrites: true,
            },
        });
    }
}

export async function copySqliteFilesExcludingUploads(
    sourceDir: string,
    targetDir: string,
): Promise<readonly string[]> {
    await mkdir(targetDir, { recursive: true });
    const entries = await readdir(sourceDir, { withFileTypes: true });
    const copied: string[] = [];
    for (const entry of entries) {
        if (entry.name === "uploads" || !entry.isFile()) {
            continue;
        }
        await copyFile(path.join(sourceDir, entry.name), path.join(targetDir, entry.name));
        copied.push(entry.name);
    }
    return copied;
}

export interface SqliteCopyVerification {
    readonly integrityOk: boolean;
    readonly foreignKeysOk: boolean;
}

export interface SqliteHandoverCommitResult {
    readonly versionId: string;
    readonly generationId: string;
    readonly runtimeGeneration: number;
}

export interface SqliteHandoverHooks {
    getDiskSpace(): Promise<{ availableBytes: number; currentSqliteBytes: number }>;
    enterSwitchingAndDrain(timeoutMs: number): Promise<void>;
    stopOldSandbox(): Promise<void>;
    copySqliteConsistently(sourceDir: string, targetDir: string): Promise<SqliteCopyVerification>;
    runIsolatedMigration(targetDir: string): Promise<void>;
    commitAtomicPointer(): Promise<SqliteHandoverCommitResult>;
    activateNewSandbox(targetDir: string): Promise<void>;
    markHasAcceptedWrites(commit: SqliteHandoverCommitResult): Promise<void>;
    rollbackBeforeCommit(reason: string): Promise<void>;
    discardCandidateCopy(targetDir: string): Promise<void>;
    enterRecoveringState(reason: string): Promise<void>;
}

export interface ExecuteSqliteHandoverInput {
    readonly sourceDataDir: string;
    readonly targetDataDir: string;
    readonly drainTimeoutMs?: number;
    readonly hooks: SqliteHandoverHooks;
}

export interface ExecuteSqliteHandoverResult {
    readonly versionId: string;
    readonly generationId: string;
    readonly runtimeGeneration: number;
    readonly hasAcceptedWrites: true;
    readonly preservedUploadsInPlace: true;
}

async function runPreCommitSteps(
    input: ExecuteSqliteHandoverInput,
    drainTimeoutMs: number,
): Promise<void> {
    await input.hooks.enterSwitchingAndDrain(drainTimeoutMs);
    await input.hooks.stopOldSandbox();
    const verification = await input.hooks.copySqliteConsistently(
        input.sourceDataDir,
        input.targetDataDir,
    );
    if (!verification.integrityOk || !verification.foreignKeysOk) {
        throw new AppError({
            statusCode: 500,
            code: "INTERNAL_ERROR",
            message: "SQLite consistency check failed after backup copy",
            details: {
                integrityOk: verification.integrityOk,
                foreignKeysOk: verification.foreignKeysOk,
            },
        });
    }
    await input.hooks.runIsolatedMigration(input.targetDataDir);
}

export async function executeSqliteHandover(
    input: ExecuteSqliteHandoverInput,
): Promise<ExecuteSqliteHandoverResult> {
    const disk = await input.hooks.getDiskSpace();
    assertSufficientHandoverDiskSpace(disk.availableBytes, disk.currentSqliteBytes);

    let enteredSwitching = false;
    try {
        enteredSwitching = true;
        await runPreCommitSteps(input, input.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS);
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await input.hooks.discardCandidateCopy(input.targetDataDir);
        if (enteredSwitching) {
            await input.hooks.rollbackBeforeCommit(reason);
        }
        throw error;
    }

    let commit: SqliteHandoverCommitResult;
    try {
        commit = await input.hooks.commitAtomicPointer();
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await input.hooks.enterRecoveringState(reason);
        throw error;
    }

    try {
        await input.hooks.activateNewSandbox(input.targetDataDir);
        await input.hooks.markHasAcceptedWrites(commit);
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await input.hooks.enterRecoveringState(reason);
        throw error;
    }

    return {
        versionId: commit.versionId,
        generationId: commit.generationId,
        runtimeGeneration: commit.runtimeGeneration,
        hasAcceptedWrites: true,
        preservedUploadsInPlace: true,
    };
}
