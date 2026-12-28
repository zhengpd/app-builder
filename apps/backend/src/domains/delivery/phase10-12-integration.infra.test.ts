import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { loadBackendEnv } from "../../config/env.js";
import { createDatabaseClient, type DatabaseClient } from "../../infrastructure/db/client.js";
import {
    assets,
    auditEvents,
    deliveryCandidates,
    projectOperations,
    projectOrigins,
    projectRepositories,
    projectVersionAssets,
    projectVersions,
    projects,
    users,
    workspaceMembers,
    workspaces,
} from "../../infrastructure/db/schema/index.js";
import { commitDeliveryCandidate } from "./delivery-gate-service.js";
import { createOrRotateShare } from "../sharing/sharing-service.js";
import {
    grantVersionRemix,
    remixPublicShare,
    setAssetRedistributionGrant,
} from "../sharing/remix-service.js";
import { createIndependentRestore } from "../versions/restore-service.js";
import { purgeExpiredTrashedProjects } from "../retention/retention-service.js";

let client: DatabaseClient;
const cleanupUserIds: bigint[] = [];

async function seedWorkspaceAndUser() {
    const [u] = await client.db
        .insert(users)
        .values({ publicId: nanoid(21) })
        .returning();
    cleanupUserIds.push(u!.id);
    const [ws] = await client.db
        .insert(workspaces)
        .values({ publicId: nanoid(21), ownerUserId: u!.id, name: "WS" })
        .returning();
    await client.db
        .insert(workspaceMembers)
        .values({ workspaceId: ws!.id, userId: u!.id, role: "owner" });
    return { user: u!, workspace: ws! };
}

beforeAll(() => {
    client = createDatabaseClient(loadBackendEnv().DATABASE_URL, 4);
});

afterAll(async () => {
    for (const uid of cleanupUserIds) {
        const wsList = await client.db
            .select()
            .from(workspaces)
            .where(eq(workspaces.ownerUserId, uid));
        for (const ws of wsList) {
            await client.db.delete(auditEvents).where(eq(auditEvents.workspaceId, ws.id));
            const projs = await client.db
                .select()
                .from(projects)
                .where(eq(projects.workspaceId, ws.id));
            for (const p of projs) {
                await client.db
                    .delete(projectVersionAssets)
                    .where(eq(projectVersionAssets.projectId, p.id));
                await client.db
                    .update(projects)
                    .set({ currentVersionId: null })
                    .where(eq(projects.id, p.id));
            }
            await client.db.delete(projects).where(eq(projects.workspaceId, ws.id));
            await client.db.delete(assets).where(eq(assets.workspaceId, ws.id));
            await client.db.delete(workspaceMembers).where(eq(workspaceMembers.workspaceId, ws.id));
            await client.db.delete(workspaces).where(eq(workspaces.id, ws.id));
        }
        await client.db.delete(users).where(eq(users.id, uid));
    }
    await client.close();
});

describe("Phase 10-12: commit candidate, asset-gated Remix, independent Restore, and D17 purge (infra)", () => {
    it("commits V1, enforces Remix asset authorization, creates independent Restore, and detaches origin on D17 purge", async () => {
        const env = loadBackendEnv();
        const owner = await seedWorkspaceAndUser();
        const visitor = await seedWorkspaceAndUser();

        const [project] = await client.db
            .insert(projects)
            .values({
                publicId: nanoid(21),
                workspaceId: owner.workspace.id,
                createdByUserId: owner.user.id,
                name: "Task App",
            })
            .returning();
        const [repo] = await client.db
            .insert(projectRepositories)
            .values({ projectId: project!.id, repositoryKey: `repo-${nanoid(12)}` })
            .returning();
        const [op] = await client.db
            .insert(projectOperations)
            .values({
                publicId: nanoid(21),
                projectId: project!.id,
                initiatedByUserId: owner.user.id,
                kind: "build",
                status: "running",
            })
            .returning();
        const [cand] = await client.db
            .insert(deliveryCandidates)
            .values({
                publicId: nanoid(21),
                projectId: project!.id,
                operationId: op!.id,
                repositoryId: repo!.id,
                commitOid: "oid-v1",
                gitRef: "refs/candidates/1",
                impactLevel: "low",
                status: "ready",
            })
            .returning();

        const committed = await commitDeliveryCandidate(client.db, {
            projectId: project!.id,
            operationId: op!.id,
            candidateId: cand!.id,
            summary: "V1",
            runtimeManifest: { template: "fullstack-ts-v1" },
            deliveryVisibility: "keep_public",
        });
        expect(committed.versionNumber).toBe(1);

        // Attach a required runtime asset to V1
        const [verRow] = await client.db
            .select()
            .from(projectVersions)
            .where(eq(projectVersions.publicId, committed.versionId))
            .limit(1);
        const [asset] = await client.db
            .insert(assets)
            .values({
                publicId: nanoid(21),
                workspaceId: owner.workspace.id,
                projectId: project!.id,
                source: "user_upload",
                mimeType: "image/png",
                originalFilename: "logo.png",
                sizeBytes: 128n,
                sha256: "abc",
                storageKey: `assets/${nanoid(16)}`,
            })
            .returning();
        await client.db.insert(projectVersionAssets).values({
            projectId: project!.id,
            versionId: verRow!.id,
            assetId: asset!.id,
            usageKind: "web_asset",
            isRequiredForRuntime: true,
        });

        // Create share, verify Remix grant blocked until asset is granted
        const share = await createOrRotateShare(client.db, {
            workspaceId: owner.workspace.id,
            userId: owner.user.id,
            projectPublicId: project!.publicId,
            expiresIn: "7d",
            shareSecret: env.AB_SHARE_CREDENTIAL_KEY_V1,
            appOrigin: env.AB_APP_ORIGIN,
        });
        await expect(
            grantVersionRemix(client.db, {
                workspaceId: owner.workspace.id,
                userId: owner.user.id,
                projectPublicId: project!.publicId,
                versionPublicId: committed.versionId,
            }),
        ).rejects.toThrow("redistribution");

        await setAssetRedistributionGrant(client.db, {
            workspaceId: owner.workspace.id,
            userId: owner.user.id,
            projectPublicId: project!.publicId,
            assetPublicId: asset!.publicId,
            granted: true,
        });
        await grantVersionRemix(client.db, {
            workspaceId: owner.workspace.id,
            userId: owner.user.id,
            projectPublicId: project!.publicId,
            versionPublicId: committed.versionId,
        });

        // Visitor remixes into their workspace
        const remixCopy = await remixPublicShare(client.db, {
            shareToken: share.shareToken,
            expectedVersionId: committed.versionId,
            targetWorkspaceId: visitor.workspace.id,
            targetUserId: visitor.user.id,
        });
        expect(remixCopy.projectId).toBeTruthy();

        // Independent Restore succeeds on matching pointer
        const restoreRes = await createIndependentRestore(client.db, {
            workspaceId: owner.workspace.id,
            userId: owner.user.id,
            projectPublicId: project!.publicId,
            sourceVersionPublicId: committed.versionId,
            expectedCurrentVersionPublicId: committed.versionId,
        });
        expect(restoreRes.status).toBe("queued");

        // D17 permanent purge: mark trashed & expired, purge detaches origin & retains audit
        const past = new Date(Date.now() - 1000);
        await client.db
            .update(projects)
            .set({ status: "trashed", deletedAt: past, purgeAfter: past })
            .where(eq(projects.id, project!.id));
        const purgedCount = await purgeExpiredTrashedProjects(client.db);
        expect(purgedCount).toBeGreaterThanOrEqual(1);

        // Remix copy survives with detached sourceProjectId = null
        const [copyRow] = await client.db
            .select()
            .from(projects)
            .where(eq(projects.publicId, remixCopy.projectId))
            .limit(1);
        expect(copyRow).toBeDefined();
        const [originRow] = await client.db
            .select()
            .from(projectOrigins)
            .where(eq(projectOrigins.projectId, copyRow!.id))
            .limit(1);
        expect(originRow!.sourceProjectId).toBeNull();
    });
});
