import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    post,
    registerU0aLifecycle,
    state,
} from "../api/u0a-infra-fixtures.js";
import {
    deliveryCandidates,
    projectOperations,
    projectRepositories,
    projectRestores,
    projectVersions,
} from "../infrastructure/db/schema/index.js";
import { commitDeliveryCandidate } from "../domains/delivery/delivery-gate-service.js";
import { executeRestoreOperation } from "./restore-runner.js";
import { recoverOrphanedRunningOperations } from "./expired-execution-recovery.js";
import { InMemorySandboxProvider } from "../infrastructure/sandbox/sandbox-provider.js";

registerU0aLifecycle();

async function setupRestoreFixture(workerId?: string, restoreStatus = "cancelling") {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
    createdUserPublicIds.push(boot.json().data.user.id);
    const submit = await post("/api/v1/projects/submit", { prompt: "Seed project", mode: "plan" });
    expect(submit.statusCode).toBe(201);
    const { projectId, operationId } = submit.json().data;
    const db = fx.dbClient.db;
    const projectOps = await db
        .select()
        .from(projectOperations)
        .where(eq(projectOperations.publicId, operationId));
    const seedOp = projectOps[0]!;
    const [repo] = await db
        .select()
        .from(projectRepositories)
        .where(eq(projectRepositories.projectId, seedOp.projectId));

    const [sourceVersion] = await db
        .insert(projectVersions)
        .values({
            publicId: nanoid(21),
            projectId: seedOp.projectId,
            versionNumber: 1n,
            repositoryId: repo!.id,
            commitOid: "a".repeat(40),
            gitRef: "refs/versions/v1",
            runtimeManifest: {},
            summary: "source v1",
        })
        .returning();
    const [restoreOp] = await db
        .insert(projectOperations)
        .values({
            publicId: nanoid(21),
            projectId: seedOp.projectId,
            initiatedByUserId: seedOp.initiatedByUserId,
            kind: "restore",
            status: restoreStatus,
            ...(workerId
                ? {
                      workerId,
                      workerLeaseExpiresAt: new Date(Date.now() + 60_000),
                  }
                : {}),
            ...(restoreStatus === "cancelling" ? { updatedAt: new Date(0) } : {}),
        })
        .returning();
    await db.insert(projectRestores).values({
        operationId: restoreOp!.id,
        projectId: seedOp.projectId,
        sourceVersionId: sourceVersion!.id,
    });
    return {
        db,
        projectId: restoreOp!.projectId,
        repo: repo!,
        sourceVersion: sourceVersion!,
        restoreOp: restoreOp!,
        operationPublicId: restoreOp!.publicId,
        projectPublicId: projectId as string,
    };
}

it("settles a cancelling Restore to cancelled from both runner entry and orphan sweep", async () => {
    const first = await setupRestoreFixture(undefined, "cancelling");
    const second = await setupRestoreFixture(undefined, "cancelling");
    try {
        await executeRestoreOperation(
            {
                db: first.db,
                env: fx.env,
                logger: fx.app.log,
                sandboxProvider: new InMemorySandboxProvider(),
            },
            {
                projectPublicId: first.projectPublicId,
                operationPublicId: first.operationPublicId,
            },
        );
        const [afterRunner] = await first.db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, first.restoreOp.id));
        expect(afterRunner?.status).toBe("cancelled");
        expect(afterRunner?.finishedAt).not.toBeNull();

        await recoverOrphanedRunningOperations(second.db);
        const [afterOrphan] = await second.db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, second.restoreOp.id));
        expect(afterOrphan?.status).toBe("cancelled");
        expect(afterOrphan?.finishedAt).not.toBeNull();
    } finally {
        for (const item of [first, second]) {
            await item.db
                .update(projectOperations)
                .set({ status: "cancelled", finishedAt: new Date() })
                .where(eq(projectOperations.id, item.restoreOp.id));
        }
    }
});

it("guards commitDeliveryCandidate by expectedWorkerId and persists restoredFromVersionId atomically", async () => {
    const workerId = "w-restore-commit";
    const item = await setupRestoreFixture(workerId, "running");
    const { db, restoreOp } = item;
    try {
        const [candidate] = await db
            .insert(deliveryCandidates)
            .values({
                publicId: nanoid(21),
                projectId: item.projectId,
                operationId: restoreOp.id,
                repositoryId: item.repo.id,
                commitOid: "b".repeat(40),
                gitRef: "refs/heads/main",
                baseVersionId: null,
                expectedCurrentVersionId: null,
                impactLevel: "low",
                status: "ready",
            })
            .returning();
        const commitInput = {
            projectId: item.projectId,
            operationId: restoreOp.id,
            candidateId: candidate!.id,
            summary: "Restore commit",
            runtimeManifest: {},
            deliveryVisibility: "keep_public" as const,
            restoredFromVersionId: item.sourceVersion.id,
        };
        await expect(
            commitDeliveryCandidate(db, { ...commitInput, expectedWorkerId: "wrong-worker" }),
        ).rejects.toMatchObject({ code: "PROJECT_WRITE_LOCKED" });
        const controller = new AbortController();
        const timeout = new Error("Run deadline reached");
        controller.abort(timeout);
        await expect(
            commitDeliveryCandidate(db, {
                ...commitInput,
                expectedWorkerId: workerId,
                signal: controller.signal,
            }),
        ).rejects.toBe(timeout);
        const [beforeCommit] = await db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, restoreOp.id));
        expect(beforeCommit?.status).toBe("running");
        const committed = await commitDeliveryCandidate(db, {
            ...commitInput,
            expectedWorkerId: workerId,
        });
        const [version] = await db
            .select()
            .from(projectVersions)
            .where(eq(projectVersions.publicId, committed.versionId));
        expect(version?.restoredFromVersionId).toBe(item.sourceVersion.id);
        const [op] = await db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.id, restoreOp.id));
        expect(op?.status).toBe("succeeded");
    } finally {
        await db
            .update(projectOperations)
            .set({ status: "cancelled", finishedAt: new Date() })
            .where(eq(projectOperations.id, restoreOp.id));
    }
});
