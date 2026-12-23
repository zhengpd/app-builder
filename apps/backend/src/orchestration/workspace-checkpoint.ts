import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { BackendEnv } from "../config/env.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import type { DatabaseExecutor } from "../infrastructure/db/tx.js";
import { AppError } from "../domains/errors.js";
import {
    agentToolCalls,
    operationCheckpoints,
    projectOperations,
} from "../infrastructure/db/schema/index.js";
import {
    commitFilesToRef,
    deleteRefIfMatches,
    readProjectTree,
    initBareRepo,
} from "../infrastructure/git/bare-repo-manager.js";
import { repoDirExists, resolveRepoDir } from "../infrastructure/git/repo-paths.js";
import type {
    SandboxFileEntry,
    SandboxProvider,
} from "../infrastructure/sandbox/sandbox-provider.js";
import { assertExecutionFence } from "./execution-fence.js";
import { collectSandboxFiles } from "./build-verifier.js";
import type { LoadedOpContext } from "./operation-loop.js";

const KIND = "workspace";

export interface WorkspaceCheckpointDeps {
    readonly db: AppDatabase;
    readonly env: BackendEnv;
}

function referencePrefix(ctx: LoadedOpContext) {
    return `refs/app-builder/checkpoints/${ctx.operation.publicId}/`;
}

export async function saveWorkspaceCheckpoint(
    deps: WorkspaceCheckpointDeps,
    ctx: LoadedOpContext,
    sandbox: { provider: SandboxProvider; id: string; root: string },
    executionId: bigint,
): Promise<void> {
    const [operation] = await deps.db
        .select({
            revision: projectOperations.inputRevision,
            status: projectOperations.status,
        })
        .from(projectOperations)
        .where(eq(projectOperations.id, ctx.operation.id));
    if (!operation || !["running", "pausing"].includes(operation.status)) {
        throw new Error("The operation is no longer eligible for a workspace checkpoint.");
    }
    const files = await collectSandboxFiles(sandbox.provider, sandbox.id, sandbox.root);
    const repoDir = resolveRepoDir(deps.env.AB_DATA_ROOT, ctx.repo.repositoryKey);
    if (!repoDirExists(deps.env.AB_DATA_ROOT, ctx.repo.repositoryKey)) await initBareRepo(repoDir);
    const ref = referencePrefix(ctx) + nanoid(21);
    const saved = await commitFilesToRef({
        repoDir,
        ref,
        files,
        message: "Save operation workspace",
    });
    try {
        const retired = await publishWorkspaceCheckpoint(
            deps.db,
            ctx,
            operation,
            saved,
            executionId,
        );
        for (const item of retired) {
            if (item.ref?.startsWith(referencePrefix(ctx)) && item.oid) {
                await deleteRefIfMatches(repoDir, item.ref, item.oid).catch(() => {});
            }
        }
    } catch (error) {
        await deleteRefIfMatches(repoDir, ref, saved.commitSha).catch(() => {});
        throw error;
    }
}

async function publishWorkspaceCheckpoint(
    db: AppDatabase,
    ctx: LoadedOpContext,
    expected: { revision: number; status: string },
    saved: { ref: string; commitSha: string },
    executionId: bigint,
) {
    return db.transaction(async (tx) => {
        const [operation] = await tx
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, ctx.operation.id))
            .for("update");
        if (
            operation?.status !== expected.status ||
            operation.inputRevision !== expected.revision ||
            operation.baseVersionId !== ctx.operation.baseVersionId
        ) {
            throw new Error("The operation changed during workspace checkpoint creation.");
        }
        await assertExecutionFence(tx, ctx.operation.id, executionId);
        const [unresolved] = await tx
            .select({ id: agentToolCalls.id })
            .from(agentToolCalls)
            .where(
                and(
                    eq(agentToolCalls.operationId, ctx.operation.id),
                    inArray(agentToolCalls.status, ["running", "unknown"]),
                ),
            )
            .limit(1);
        if (unresolved)
            throw new Error("A tool result requires reconciliation before saving the workspace.");
        const retired = await tx
            .update(operationCheckpoints)
            .set({ isActive: false, releasedAt: new Date() })
            .where(
                and(
                    eq(operationCheckpoints.operationId, ctx.operation.id),
                    eq(operationCheckpoints.kind, KIND),
                    eq(operationCheckpoints.isActive, true),
                ),
            )
            .returning({
                ref: operationCheckpoints.tempGitRef,
                oid: operationCheckpoints.tempCommitOid,
            });
        await tx.insert(operationCheckpoints).values({
            publicId: nanoid(21),
            projectId: ctx.project.id,
            operationId: ctx.operation.id,
            kind: KIND,
            inputRevision: expected.revision,
            baseVersionId: operation.baseVersionId,
            tempCommitOid: saved.commitSha,
            tempGitRef: saved.ref,
            resumeCursor: { phase: operation.phase },
        });
        return retired;
    });
}

export async function closeInterruptedToolsBeforeCheckpoint(
    db: DatabaseExecutor,
    operationId: bigint,
): Promise<void> {
    await db
        .update(agentToolCalls)
        .set({
            status: "failed",
            errorCode: "EXECUTION_INTERRUPTED",
            resultSummary: {
                ok: false,
                summary:
                    "Tool aborted by pause; outcome unconfirmed and closed without automatic replay.",
            },
            updatedAt: new Date(),
        })
        .where(
            and(
                eq(agentToolCalls.operationId, operationId),
                inArray(agentToolCalls.status, ["running", "unknown"]),
            ),
        );
}

export async function loadWorkspaceCheckpoint(
    deps: WorkspaceCheckpointDeps,
    ctx: LoadedOpContext,
): Promise<{ checkpointId: bigint; files: SandboxFileEntry[] } | null> {
    const [checkpoint] = await deps.db
        .select()
        .from(operationCheckpoints)
        .where(
            and(
                eq(operationCheckpoints.operationId, ctx.operation.id),
                eq(operationCheckpoints.projectId, ctx.project.id),
                eq(operationCheckpoints.kind, KIND),
                eq(operationCheckpoints.isActive, true),
            ),
        )
        .orderBy(desc(operationCheckpoints.createdAt), desc(operationCheckpoints.id))
        .limit(1);
    const [lastWrite] = await deps.db
        .select({ updatedAt: agentToolCalls.updatedAt })
        .from(agentToolCalls)
        .where(
            and(
                eq(agentToolCalls.operationId, ctx.operation.id),
                eq(agentToolCalls.sideEffectLevel, "sandbox_write"),
                inArray(agentToolCalls.status, ["succeeded", "failed", "unknown"]),
            ),
        )
        .orderBy(desc(agentToolCalls.updatedAt))
        .limit(1);
    if (
        lastWrite &&
        (!checkpoint || checkpoint.createdAt.getTime() < lastWrite.updatedAt.getTime())
    ) {
        throw new AppError({
            statusCode: 409,
            code: "PROJECT_WRITE_LOCKED",
            message:
                "Workspace checkpoint does not cover the latest sandbox writes; refusing stale replay.",
        });
    }
    if (!checkpoint) return null;
    if (
        checkpoint.baseVersionId !== ctx.operation.baseVersionId ||
        checkpoint.inputRevision > ctx.operation.inputRevision ||
        !checkpoint.tempGitRef?.startsWith(referencePrefix(ctx)) ||
        !checkpoint.tempCommitOid ||
        !/^[a-f\d]{40,64}$/.test(checkpoint.tempCommitOid)
    ) {
        throw new Error("The workspace checkpoint does not match the operation.");
    }
    const repoDir = resolveRepoDir(deps.env.AB_DATA_ROOT, ctx.repo.repositoryKey);
    const tree = await readProjectTree(repoDir, checkpoint.tempCommitOid);
    return {
        checkpointId: checkpoint.id,
        files: Object.entries(tree.files).map(([path, content]) => ({ path, content })),
    };
}

export async function releaseFinishedWorkspaceCheckpoints(
    deps: WorkspaceCheckpointDeps,
    ctx: LoadedOpContext,
): Promise<void> {
    const [op] = await deps.db
        .select({ finishedAt: projectOperations.finishedAt })
        .from(projectOperations)
        .where(eq(projectOperations.id, ctx.operation.id));
    if (!op?.finishedAt) return;
    const refs = await deps.db
        .select({
            id: operationCheckpoints.id,
            ref: operationCheckpoints.tempGitRef,
            oid: operationCheckpoints.tempCommitOid,
        })
        .from(operationCheckpoints)
        .where(
            and(
                eq(operationCheckpoints.operationId, ctx.operation.id),
                eq(operationCheckpoints.kind, KIND),
                eq(operationCheckpoints.isActive, true),
            ),
        );
    const repoDir = resolveRepoDir(deps.env.AB_DATA_ROOT, ctx.repo.repositoryKey);
    for (const item of refs) {
        if (!item.ref?.startsWith(referencePrefix(ctx)) || !item.oid) {
            throw new Error("Invalid persisted workspace checkpoint reference.");
        }
        await deleteRefIfMatches(repoDir, item.ref, item.oid);
        await deps.db
            .update(operationCheckpoints)
            .set({ isActive: false, releasedAt: new Date() })
            .where(eq(operationCheckpoints.id, item.id));
    }
}
