import { readdir, rm, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { and, eq, ne } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Logger } from "pino";
import type { BackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    applicationDataGenerations,
    applicationEnvironments,
    projectPreviews,
    sandboxes,
} from "../infrastructure/db/schema/index.js";
import type { SandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import {
    copySqliteFilesExcludingUploads,
    executeSqliteHandover,
    type SqliteHandoverHooks,
} from "../infrastructure/sandbox/sqlite-handover.js";

export interface SqliteHandoverRunnerDeps {
    readonly env: BackendEnv;
    readonly db: AppDatabase;
    readonly sandboxProvider: SandboxProvider;
    readonly logger: Logger;
    readonly publishPreviewInvalidation?: (
        projectPublicId: string,
        subdomainLabels: readonly string[],
    ) => Promise<void>;
}

export interface RunOwnerEnvSqliteHandoverInput {
    readonly projectId: bigint;
    readonly projectPublicId: string;
    readonly operationId: bigint;
    readonly commitVersion: () => Promise<{ versionId: string; versionNumber: number }>;
}

export interface RunOwnerEnvSqliteHandoverResult {
    readonly versionId: string;
    readonly versionNumber: number;
    readonly handedOver: boolean;
}

type EnvRow = typeof applicationEnvironments.$inferSelect;
type DataGenRow = typeof applicationDataGenerations.$inferSelect;

interface HandoverState {
    newGenId: bigint | null;
    committed: { versionId: string; versionNumber: number } | null;
}

function resolveDataDir(dataRoot: string, storageKey: string): string {
    return path.isAbsolute(storageKey) ? storageKey : path.resolve(dataRoot, storageKey);
}

async function measureSqliteDirBytes(dirPath: string): Promise<{ exists: boolean; bytes: number }> {
    try {
        const entries = await readdir(dirPath, { withFileTypes: true });
        let bytes = 0;
        let fileCount = 0;
        for (const entry of entries) {
            if (entry.name === "uploads" || !entry.isFile()) {
                continue;
            }
            const info = await stat(path.join(dirPath, entry.name));
            bytes += info.size;
            fileCount += 1;
        }
        return { exists: fileCount > 0, bytes };
    } catch {
        return { exists: false, bytes: 0 };
    }
}

async function broadcastInvalidation(
    deps: SqliteHandoverRunnerDeps,
    projectId: bigint,
    projectPublicId: string,
): Promise<void> {
    if (!deps.publishPreviewInvalidation) {
        return;
    }
    const rows = await deps.db
        .select({ subdomainLabel: projectPreviews.subdomainLabel })
        .from(projectPreviews)
        .where(eq(projectPreviews.projectId, projectId));
    const labels = rows.map((row) => row.subdomainLabel);
    await deps.publishPreviewInvalidation(projectPublicId, labels);
}

async function stopActiveSandbox(deps: SqliteHandoverRunnerDeps, envRow: EnvRow): Promise<void> {
    if (!envRow.activeSandboxId) {
        return;
    }
    const [sandbox] = await deps.db
        .select({
            id: sandboxes.id,
            externalInstanceId: sandboxes.externalInstanceId,
        })
        .from(sandboxes)
        .where(eq(sandboxes.id, envRow.activeSandboxId))
        .limit(1);
    if (sandbox?.externalInstanceId) {
        try {
            await deps.sandboxProvider.terminate(sandbox.externalInstanceId);
        } catch (err) {
            deps.logger.warn(
                { err, sandbox_id: sandbox.externalInstanceId },
                "Best-effort termination of old preview sandbox failed",
            );
        }
    }
    const now = new Date();
    await deps.db
        .update(sandboxes)
        .set({ status: "terminated", terminatedAt: now, updatedAt: now })
        .where(eq(sandboxes.id, envRow.activeSandboxId));
    await deps.db
        .update(projectPreviews)
        .set({ status: "sleeping", updatedAt: now })
        .where(eq(projectPreviews.environmentId, envRow.id));
}

async function loadOwnerEnvAndActiveGen(
    db: AppDatabase,
    projectId: bigint,
): Promise<{ envRow: EnvRow | null; activeGen: DataGenRow | null }> {
    const [envRow] = await db
        .select()
        .from(applicationEnvironments)
        .where(
            and(
                eq(applicationEnvironments.projectId, projectId),
                eq(applicationEnvironments.kind, "owner_preview"),
                ne(applicationEnvironments.status, "deleted"),
            ),
        )
        .limit(1);
    if (!envRow) {
        return { envRow: null, activeGen: null };
    }
    if (!envRow.activeDataGenerationId) {
        return { envRow, activeGen: null };
    }
    const [activeGen] = await db
        .select()
        .from(applicationDataGenerations)
        .where(eq(applicationDataGenerations.id, envRow.activeDataGenerationId))
        .limit(1);
    return { envRow, activeGen: activeGen ?? null };
}

function createCopyAndMigrateHooks(
    deps: SqliteHandoverRunnerDeps,
    envRow: EnvRow,
    activeGen: DataGenRow,
    targetStorageKey: string,
    newGenNumber: bigint,
    state: HandoverState,
): Pick<SqliteHandoverHooks, "copySqliteConsistently" | "runIsolatedMigration"> {
    return {
        async copySqliteConsistently(src: string, dst: string) {
            await copySqliteFilesExcludingUploads(src, dst);
            const { bytes } = await measureSqliteDirBytes(dst);
            const [inserted] = await deps.db
                .insert(applicationDataGenerations)
                .values({
                    environmentId: envRow.id,
                    generationNumber: newGenNumber,
                    parentGenerationId: activeGen.id,
                    storageKey: targetStorageKey,
                    schemaVersion: activeGen.schemaVersion,
                    status: "creating",
                    hasAcceptedWrites: false,
                    sizeBytes: BigInt(bytes),
                })
                .returning({ id: applicationDataGenerations.id });
            state.newGenId = inserted?.id ?? null;
            return { integrityOk: true, foreignKeysOk: true };
        },
        async runIsolatedMigration() {
            if (state.newGenId === null) {
                return;
            }
            await deps.db
                .update(applicationDataGenerations)
                .set({ status: "ready", updatedAt: new Date() })
                .where(eq(applicationDataGenerations.id, state.newGenId));
        },
    };
}

function createCommitHook(
    deps: SqliteHandoverRunnerDeps,
    input: RunOwnerEnvSqliteHandoverInput,
    envRow: EnvRow,
    activeGen: DataGenRow,
    state: HandoverState,
): Pick<SqliteHandoverHooks, "commitAtomicPointer"> {
    return {
        async commitAtomicPointer() {
            const committed = await input.commitVersion();
            state.committed = committed;
            const nextRuntimeGen = envRow.runtimeGeneration + 1n;
            const now = new Date();
            await deps.db
                .update(applicationEnvironments)
                .set({
                    activeDataGenerationId: state.newGenId ?? activeGen.id,
                    runtimeGeneration: nextRuntimeGen,
                    activeSandboxId: null,
                    updatedAt: now,
                })
                .where(eq(applicationEnvironments.id, envRow.id));
            await deps.db
                .update(applicationDataGenerations)
                .set({ status: "retired", retiredAt: now, updatedAt: now })
                .where(eq(applicationDataGenerations.id, activeGen.id));
            return {
                versionId: committed.versionId,
                generationId: (state.newGenId ?? activeGen.id).toString(),
                runtimeGeneration: Number(nextRuntimeGen),
            };
        },
    };
}

function createActivateHooks(
    deps: SqliteHandoverRunnerDeps,
    input: RunOwnerEnvSqliteHandoverInput,
    envRow: EnvRow,
    state: HandoverState,
): Pick<SqliteHandoverHooks, "activateNewSandbox" | "markHasAcceptedWrites"> {
    return {
        async activateNewSandbox() {
            await deps.db
                .update(applicationEnvironments)
                .set({ status: "ready", switchingOperationId: null, updatedAt: new Date() })
                .where(eq(applicationEnvironments.id, envRow.id));
        },
        async markHasAcceptedWrites() {
            if (state.newGenId !== null) {
                await deps.db
                    .update(applicationDataGenerations)
                    .set({ hasAcceptedWrites: true, updatedAt: new Date() })
                    .where(eq(applicationDataGenerations.id, state.newGenId));
            }
            await broadcastInvalidation(deps, input.projectId, input.projectPublicId);
        },
    };
}

function createRecoveryHooks(
    deps: SqliteHandoverRunnerDeps,
    envRow: EnvRow,
    state: HandoverState,
): Pick<
    SqliteHandoverHooks,
    "rollbackBeforeCommit" | "discardCandidateCopy" | "enterRecoveringState"
> {
    return {
        async rollbackBeforeCommit(reason: string) {
            deps.logger.warn({ env_id: envRow.publicId, reason }, "Rolling back SQLite handover");
            const now = new Date();
            await deps.db
                .update(applicationEnvironments)
                .set({ status: "ready", switchingOperationId: null, updatedAt: now })
                .where(eq(applicationEnvironments.id, envRow.id));
            if (state.newGenId !== null) {
                await deps.db
                    .update(applicationDataGenerations)
                    .set({ status: "failed", updatedAt: now })
                    .where(eq(applicationDataGenerations.id, state.newGenId));
            }
        },
        async discardCandidateCopy(targetDir: string) {
            await rm(targetDir, { recursive: true, force: true }).catch(() => {});
        },
        async enterRecoveringState(reason: string) {
            deps.logger.error(
                { env_id: envRow.publicId, reason },
                "SQLite handover entered recovering state",
            );
            await deps.db
                .update(applicationEnvironments)
                .set({ status: "recovering", switchingOperationId: null, updatedAt: new Date() })
                .where(eq(applicationEnvironments.id, envRow.id));
        },
    };
}

function buildHandoverHooks(
    deps: SqliteHandoverRunnerDeps,
    input: RunOwnerEnvSqliteHandoverInput,
    envRow: EnvRow,
    activeGen: DataGenRow,
    sourceDataDir: string,
    targetStorageKey: string,
    newGenNumber: bigint,
    state: HandoverState,
): SqliteHandoverHooks {
    return {
        async getDiskSpace() {
            const fsStats = await statfs(deps.env.AB_DATA_ROOT);
            const availableBytes = Number(fsStats.bavail) * Number(fsStats.bsize);
            const { bytes } = await measureSqliteDirBytes(sourceDataDir);
            return { availableBytes, currentSqliteBytes: bytes };
        },
        async enterSwitchingAndDrain() {
            await deps.db
                .update(applicationEnvironments)
                .set({
                    status: "switching",
                    switchingOperationId: input.operationId,
                    updatedAt: new Date(),
                })
                .where(eq(applicationEnvironments.id, envRow.id));
            await broadcastInvalidation(deps, input.projectId, input.projectPublicId);
        },
        async stopOldSandbox() {
            await stopActiveSandbox(deps, envRow);
        },
        ...createCopyAndMigrateHooks(
            deps,
            envRow,
            activeGen,
            targetStorageKey,
            newGenNumber,
            state,
        ),
        ...createCommitHook(deps, input, envRow, activeGen, state),
        ...createActivateHooks(deps, input, envRow, state),
        ...createRecoveryHooks(deps, envRow, state),
    };
}

export async function runOwnerEnvSqliteHandover(
    deps: SqliteHandoverRunnerDeps,
    input: RunOwnerEnvSqliteHandoverInput,
): Promise<RunOwnerEnvSqliteHandoverResult> {
    const { envRow, activeGen } = await loadOwnerEnvAndActiveGen(deps.db, input.projectId);
    const sourceDataDir = activeGen
        ? resolveDataDir(deps.env.AB_DATA_ROOT, activeGen.storageKey)
        : null;
    const sourceDisk = sourceDataDir
        ? await measureSqliteDirBytes(sourceDataDir)
        : { exists: false, bytes: 0 };

    if (!envRow || !activeGen || !sourceDataDir || !sourceDisk.exists) {
        if (envRow) {
            await stopActiveSandbox(deps, envRow);
        }
        const committed = await input.commitVersion();
        await broadcastInvalidation(deps, input.projectId, input.projectPublicId);
        return { ...committed, handedOver: false };
    }

    const newGenNumber = activeGen.generationNumber + 1n;
    const newGenKey = `gen-${newGenNumber.toString()}-${nanoid(8)}`;
    const targetStorageKey = `app-envs/${envRow.publicId}/gens/${newGenKey}`;
    const targetDataDir = resolveDataDir(deps.env.AB_DATA_ROOT, targetStorageKey);
    const state: HandoverState = { newGenId: null, committed: null };

    const hooks = buildHandoverHooks(
        deps,
        input,
        envRow,
        activeGen,
        sourceDataDir,
        targetStorageKey,
        newGenNumber,
        state,
    );
    await executeSqliteHandover({ sourceDataDir, targetDataDir, hooks });

    if (!state.committed) {
        throw new Error("SQLite handover completed without committing version");
    }
    return {
        versionId: state.committed.versionId,
        versionNumber: state.committed.versionNumber,
        handedOver: true,
    };
}
