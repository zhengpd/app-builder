import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Logger } from "pino";
import type { OperationStatus } from "@app-builder/contracts";
import type { BackendEnv } from "../config/env.js";
import { isTerminalOperationStatus } from "../domains/operations/state-machine.js";
import type { AppDatabase } from "../infrastructure/db/client.js";
import {
    projectOperations,
    projectRepositories,
    projectRestores,
    projectVersions,
    projects,
} from "../infrastructure/db/schema/index.js";
import {
    commitFilesToRef,
    readProjectTree,
    initBareRepo,
} from "../infrastructure/git/bare-repo-manager.js";
import { repoDirExists, resolveRepoDir } from "../infrastructure/git/repo-paths.js";
import type { SandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";
import {
    assertOperationClaim,
    claimOperationWorker,
    releaseOperationWorker,
    renewOperationLease,
} from "./execution-fence.js";
import {
    commitVerifiedBuildToVersion,
    transitionOperationStatus,
} from "./orchestration-helpers.js";

export interface RestoreRunnerDeps {
    readonly env: BackendEnv;
    readonly db: AppDatabase;
    readonly logger: Logger;
    readonly sandboxProvider: SandboxProvider;
}

interface LoadedRestoreContext {
    readonly project: typeof projects.$inferSelect;
    readonly operation: typeof projectOperations.$inferSelect;
    readonly restore: typeof projectRestores.$inferSelect;
    readonly sourceVersion: typeof projectVersions.$inferSelect;
    readonly repo: typeof projectRepositories.$inferSelect;
}

async function loadRestoreContext(
    db: AppDatabase,
    projectPublicId: string,
    operationPublicId: string,
): Promise<LoadedRestoreContext | null> {
    const [project] = await db
        .select()
        .from(projects)
        .where(eq(projects.publicId, projectPublicId))
        .limit(1);
    if (!project) return null;

    const [operation] = await db
        .select()
        .from(projectOperations)
        .where(
            and(
                eq(projectOperations.projectId, project.id),
                eq(projectOperations.publicId, operationPublicId),
                eq(projectOperations.kind, "restore"),
            ),
        )
        .limit(1);
    if (!operation) return null;

    const [restore] = await db
        .select()
        .from(projectRestores)
        .where(eq(projectRestores.operationId, operation.id))
        .limit(1);
    if (!restore) return null;

    const [sourceVersion] = await db
        .select()
        .from(projectVersions)
        .where(eq(projectVersions.id, restore.sourceVersionId))
        .limit(1);
    const [repo] = await db
        .select()
        .from(projectRepositories)
        .where(eq(projectRepositories.projectId, project.id))
        .limit(1);
    if (!sourceVersion || !repo) return null;

    return { project, operation, restore, sourceVersion, repo };
}

async function performRestoreCommit(
    deps: RestoreRunnerDeps,
    ctx: LoadedRestoreContext,
    workerId: string,
): Promise<void> {
    const repoDir = resolveRepoDir(deps.env.AB_DATA_ROOT, ctx.repo.repositoryKey);
    if (!repoDirExists(deps.env.AB_DATA_ROOT, ctx.repo.repositoryKey)) {
        await initBareRepo(repoDir);
    }
    const tree = await readProjectTree(repoDir, ctx.sourceVersion.commitOid);
    const files = Object.entries(tree.files).map(([filePath, content]) => ({
        path: filePath,
        content,
    }));
    await assertOperationClaim(deps.db, ctx.operation.id, workerId);
    const summary = `Restored from v${ctx.sourceVersion.versionNumber.toString()}`;
    const commitRes = await commitFilesToRef({
        repoDir,
        ref: "refs/heads/main",
        message: summary,
        files,
    });
    await commitVerifiedBuildToVersion(deps.db, {
        projectId: ctx.project.id,
        operationId: ctx.operation.id,
        repositoryId: ctx.repo.id,
        commitOid: commitRes.commitSha,
        gitRef: commitRes.ref,
        baseVersionId: ctx.operation.baseVersionId,
        expectedCurrentVersionId: ctx.operation.expectedCurrentVersionId,
        imageDigest: deps.env.AB_SANDBOX_IMAGE,
        summary,
        expectedWorkerId: workerId,
        restoredFromVersionId: ctx.sourceVersion.id,
    });
}

async function settleCancelledIfNeeded(
    deps: RestoreRunnerDeps,
    ctx: LoadedRestoreContext,
    workerId?: string,
): Promise<void> {
    await transitionOperationStatus(deps.db, {
        projectId: ctx.project.id,
        projectPublicId: ctx.project.publicId,
        operationId: ctx.operation.id,
        operationPublicId: ctx.operation.publicId,
        kind: ctx.operation.kind,
        status: "cancelled",
        phase: null,
        markFinished: true,
        expectedStatus: "cancelling",
        ...(workerId !== undefined ? { expectedWorkerId: workerId } : {}),
    });
}

export async function executeRestoreOperation(
    deps: RestoreRunnerDeps,
    input: { projectPublicId: string; operationPublicId: string },
): Promise<void> {
    const ctx = await loadRestoreContext(deps.db, input.projectPublicId, input.operationPublicId);
    if (!ctx) {
        deps.logger.warn(input, "Restore operation context not found; skipping");
        return;
    }
    const initialStatus = ctx.operation.status as OperationStatus;
    if (isTerminalOperationStatus(initialStatus)) return;
    if (initialStatus === "cancelling") {
        await settleCancelledIfNeeded(deps, ctx);
        return;
    }
    if (initialStatus !== "queued" && initialStatus !== "preparing") return;
    const workerId = nanoid(21);
    if (!(await claimOperationWorker(deps.db, ctx.operation.id, workerId))) return;
    const leaseTimer = setInterval(() => {
        void renewOperationLease(deps.db, ctx.operation.id, workerId).catch(() => {});
    }, 15_000);
    leaseTimer.unref();
    try {
        const started = await transitionOperationStatus(deps.db, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            kind: ctx.operation.kind,
            status: "running",
            phase: "delivering",
            markStarted: !ctx.operation.startedAt,
            expectedStatus: initialStatus,
            expectedWorkerId: workerId,
        });
        if (!started) {
            await settleCancelledIfNeeded(deps, ctx, workerId);
            return;
        }
        await performRestoreCommit(deps, ctx, workerId);
    } catch (error) {
        deps.logger.error({ err: error, ...input }, "Restore operation failed");
        await transitionOperationStatus(deps.db, {
            projectId: ctx.project.id,
            projectPublicId: ctx.project.publicId,
            operationId: ctx.operation.id,
            operationPublicId: ctx.operation.publicId,
            kind: ctx.operation.kind,
            status: "failed",
            phase: null,
            errorCode: "INTERNAL_ERROR",
            markFinished: true,
            expectedStatus: "running",
            expectedWorkerId: workerId,
        });
        await settleCancelledIfNeeded(deps, ctx, workerId);
    } finally {
        clearInterval(leaseTimer);
        await releaseOperationWorker(deps.db, ctx.operation.id, workerId).catch(() => {});
    }
}
