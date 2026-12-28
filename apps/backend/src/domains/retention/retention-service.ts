import { and, eq, inArray, isNotNull, isNull, lte, ne } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { AppDatabase } from "../../infrastructure/db/client.js";
import { deleteRefIfMatches } from "../../infrastructure/git/bare-repo-manager.js";
import { repoDirExists, resolveRepoDir } from "../../infrastructure/git/repo-paths.js";
import { createLocalObjectStore } from "../../infrastructure/storage/local-object-store.js";
import type { DatabaseTransaction } from "../../infrastructure/db/tx.js";
import {
    agentMessages,
    agentContextCheckpoints,
    agentToolCalls,
    applicationDataGenerations,
    applicationEnvironments,
    artifactDependencies,
    artifacts,
    assets,
    auditEvents,
    demoSessions,
    messageAssets,
    messages,
    projectOperations,
    operationCheckpoints,
    projectRepositories,
    projectOrigins,
    projectVersionAssets,
    projects,
    sandboxes,
} from "../../infrastructure/db/schema/index.js";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

async function cleanupRestrictedJoinRows(
    tx: DatabaseTransaction,
    projectId: bigint,
): Promise<void> {
    const projectMsgs = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.projectId, projectId));
    if (projectMsgs.length > 0) {
        await tx.delete(messageAssets).where(
            inArray(
                messageAssets.messageId,
                projectMsgs.map((m) => m.id),
            ),
        );
    }
    const projectArtifacts = await tx
        .select({ id: artifacts.id })
        .from(artifacts)
        .where(eq(artifacts.projectId, projectId));
    if (projectArtifacts.length > 0) {
        await tx.delete(artifactDependencies).where(
            inArray(
                artifactDependencies.dependsOnArtifactId,
                projectArtifacts.map((a) => a.id),
            ),
        );
    }
    await tx.delete(projectVersionAssets).where(eq(projectVersionAssets.projectId, projectId));
    await tx
        .update(sandboxes)
        .set({ mountedDataGenerationId: null, status: "terminated", terminatedAt: new Date() })
        .where(eq(sandboxes.projectId, projectId));
    await tx
        .update(applicationEnvironments)
        .set({ activeDataGenerationId: null, activeSandboxId: null, activeVersionId: null })
        .where(eq(applicationEnvironments.projectId, projectId));
    await tx
        .update(projects)
        .set({ currentVersionId: null, thumbnailAssetId: null })
        .where(eq(projects.id, projectId));
}

async function deleteProjectEnvGenerationsTx(
    tx: DatabaseTransaction,
    projectId: bigint,
): Promise<void> {
    const envs = await tx
        .select({ id: applicationEnvironments.id })
        .from(applicationEnvironments)
        .where(eq(applicationEnvironments.projectId, projectId));
    if (envs.length > 0) {
        await tx.delete(applicationDataGenerations).where(
            inArray(
                applicationDataGenerations.environmentId,
                envs.map((e) => e.id),
            ),
        );
    }
}

async function purgeSingleTrashedProject(
    tx: DatabaseTransaction,
    item: { id: bigint; publicId: string; workspaceId: bigint },
    now: Date,
): Promise<{ purged: boolean; assetStorageKeys: string[] }> {
    const [locked] = await tx
        .select()
        .from(projects)
        .where(and(eq(projects.id, item.id), eq(projects.status, "trashed")))
        .for("update");
    if (!locked) return { purged: false, assetStorageKeys: [] };
    const assetRows = await tx
        .select({ storageKey: assets.storageKey })
        .from(assets)
        .where(eq(assets.projectId, item.id));
    await tx
        .update(projects)
        .set({ status: "purging", updatedAt: now })
        .where(eq(projects.id, item.id));
    await tx
        .update(projectOrigins)
        .set({ sourceProjectId: null, sourceVersionId: null, sourceShareId: null })
        .where(eq(projectOrigins.sourceProjectId, item.id));
    await cleanupRestrictedJoinRows(tx, item.id);
    await tx.insert(auditEvents).values({
        publicId: nanoid(21),
        workspaceId: item.workspaceId,
        projectId: null,
        actorUserId: null,
        action: "project_purged",
        targetType: "project",
        targetRef: item.publicId,
        outcome: "succeeded",
        metadata: {},
    });
    await deleteProjectEnvGenerationsTx(tx, item.id);
    await tx.delete(projects).where(eq(projects.id, item.id));
    return { purged: true, assetStorageKeys: assetRows.map((row) => row.storageKey) };
}

export async function purgeExpiredTrashedProjects(
    db: AppDatabase,
    now = new Date(),
    dataRoot?: string,
): Promise<number> {
    const due = await db
        .select({ id: projects.id, publicId: projects.publicId, workspaceId: projects.workspaceId })
        .from(projects)
        .where(and(eq(projects.status, "trashed"), lte(projects.purgeAfter, now)))
        .limit(20);

    const store = dataRoot ? createLocalObjectStore(dataRoot) : null;
    let purged = 0;
    for (const item of due) {
        const result = await db.transaction((tx) => purgeSingleTrashedProject(tx, item, now));
        if (result.purged) {
            purged += 1;
            if (store) {
                for (const key of result.assetStorageKeys) {
                    await store.remove(key).catch(() => {});
                }
            }
        }
    }
    return purged;
}

async function removeExpiredCheckpointRefs(
    db: AppDatabase,
    operationId: bigint,
    operationPublicId: string,
    repositoryKey: string | null,
    root: string,
): Promise<void> {
    if (!repositoryKey || !repoDirExists(root, repositoryKey)) return;
    const repoDir = resolveRepoDir(root, repositoryKey);
    const rows = await db
        .select({ ref: operationCheckpoints.tempGitRef, oid: operationCheckpoints.tempCommitOid })
        .from(operationCheckpoints)
        .where(
            and(
                eq(operationCheckpoints.operationId, operationId),
                eq(operationCheckpoints.kind, "workspace"),
            ),
        );
    for (const row of rows) {
        if (!row.ref?.startsWith(`refs/app-builder/checkpoints/${operationPublicId}/`) || !row.oid)
            continue;
        await deleteRefIfMatches(repoDir, row.ref, row.oid);
    }
}

async function findPurgeableToolObjectKeys(
    db: AppDatabase,
    operationId: bigint,
): Promise<string[]> {
    const rows = await db
        .select({ resultObjectKey: agentToolCalls.resultObjectKey })
        .from(agentToolCalls)
        .where(
            and(
                eq(agentToolCalls.operationId, operationId),
                ne(agentToolCalls.status, "unknown"),
                ne(agentToolCalls.status, "running"),
                isNotNull(agentToolCalls.resultObjectKey),
            ),
        );
    return rows.flatMap((row) => (row.resultObjectKey ? [row.resultObjectKey] : []));
}

async function purgeSingleOperationDetails(
    db: AppDatabase,
    op: { id: bigint; publicId: string; repo: string | null },
    now: Date,
    dataRoot: string | undefined,
    objectKeys: readonly string[],
): Promise<void> {
    if (dataRoot) await removeExpiredCheckpointRefs(db, op.id, op.publicId, op.repo, dataRoot);
    await db.transaction(async (tx) => {
        if (dataRoot) {
            await tx
                .delete(operationCheckpoints)
                .where(
                    and(
                        eq(operationCheckpoints.operationId, op.id),
                        eq(operationCheckpoints.kind, "workspace"),
                    ),
                );
        }
        await tx.delete(agentMessages).where(eq(agentMessages.operationId, op.id));
        await tx
            .delete(agentContextCheckpoints)
            .where(eq(agentContextCheckpoints.operationId, op.id));
        await tx
            .delete(agentToolCalls)
            .where(
                and(
                    eq(agentToolCalls.operationId, op.id),
                    ne(agentToolCalls.status, "unknown"),
                    ne(agentToolCalls.status, "running"),
                ),
            );
        await tx
            .update(projectOperations)
            .set({ detailPurgedAt: now, updatedAt: now })
            .where(eq(projectOperations.id, op.id));
    });
    const objectStore = dataRoot ? createLocalObjectStore(dataRoot) : undefined;
    if (!objectStore) return;
    for (const key of objectKeys) {
        await objectStore.remove(key).catch(() => {});
    }
}

export async function purgeExpiredOperationDetails(
    db: AppDatabase,
    now = new Date(),
    dataRoot?: string,
): Promise<number> {
    const cutoff = new Date(now.getTime() - THIRTY_DAYS_MS);
    const expiredOps = await db
        .select({
            id: projectOperations.id,
            publicId: projectOperations.publicId,
            repo: projectRepositories.repositoryKey,
        })
        .from(projectOperations)
        .leftJoin(
            projectRepositories,
            eq(projectRepositories.projectId, projectOperations.projectId),
        )
        .where(
            and(
                isNotNull(projectOperations.finishedAt),
                lte(projectOperations.finishedAt, cutoff),
                isNull(projectOperations.detailPurgedAt),
            ),
        )
        .limit(50);

    for (const op of expiredOps) {
        const objectKeys = dataRoot ? await findPurgeableToolObjectKeys(db, op.id) : [];
        await purgeSingleOperationDetails(db, op, now, dataRoot, objectKeys);
    }
    return expiredOps.length;
}

export async function cleanupIdleDemoSessions(db: AppDatabase, now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - SEVEN_DAYS_MS);
    const idle = await db
        .select({ id: demoSessions.id })
        .from(demoSessions)
        .where(and(eq(demoSessions.status, "active"), lte(demoSessions.lastAccessedAt, cutoff)))
        .limit(50);

    let cleaned = 0;
    for (const row of idle) {
        await db.transaction(async (tx) => {
            const [locked] = await tx
                .select()
                .from(demoSessions)
                .where(and(eq(demoSessions.id, row.id), eq(demoSessions.status, "active")))
                .for("update");
            if (!locked || locked.lastAccessedAt.getTime() > cutoff.getTime()) {
                return;
            }
            await tx
                .update(demoSessions)
                .set({ status: "cleaned", updatedAt: now })
                .where(eq(demoSessions.id, locked.id));
            cleaned += 1;
        });
    }
    return cleaned;
}
