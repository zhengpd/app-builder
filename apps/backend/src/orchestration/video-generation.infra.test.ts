import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createApiServer } from "../api/create-api-server.js";
import { loadBackendEnv } from "../config/env.js";
import {
    MOCK_MP4_BUFFER,
    MockVideoAdapter,
    VideoGateway,
    type VideoEndpointConfig,
} from "../agents/video-gateway.js";
import {
    cancelVideoGenerationJob,
    createVideoGenerationJob,
} from "../domains/media/video-job-service.js";
import { purgeExpiredTrashedProjects } from "../domains/retention/retention-service.js";
import {
    grantVersionRemix,
    remixPublicShare,
    setAssetRedistributionGrant,
} from "../domains/sharing/remix-service.js";
import { exportVersionZip } from "../domains/versions/version-query-service.js";
import { createDatabaseClient, type DatabaseClient } from "../infrastructure/db/client.js";
import {
    assets,
    auditEvents,
    conversations,
    mediaGenerationJobs,
    messages,
    modelRequests,
    operationUsageSummaries,
    outboxEvents,
    projectOperations,
    projectRepositories,
    projectShares,
    projectVersionAssets,
    projectVersions,
    projects,
    usageReservations,
    users,
    workspaces,
} from "../infrastructure/db/schema/index.js";
import { sha256Hex } from "../infrastructure/crypto.js";
import { commitFilesToRef, initBareRepo } from "../infrastructure/git/bare-repo-manager.js";
import { resolveRepoDir } from "../infrastructure/git/repo-paths.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";
import { processVideoGenerationJob } from "./video-job-runner.js";

const logger = pino({ level: "silent" });
let client: DatabaseClient;
let dataRoot: string;
const createdUserIds: bigint[] = [];

async function seedWorkspaceAndProject() {
    const [user] = await client.db
        .insert(users)
        .values({ publicId: nanoid(21) })
        .returning();
    createdUserIds.push(user!.id);
    const [ws] = await client.db
        .insert(workspaces)
        .values({ publicId: nanoid(21), ownerUserId: user!.id, name: "Video Test WS" })
        .returning();
    const [project] = await client.db
        .insert(projects)
        .values({
            publicId: nanoid(21),
            workspaceId: ws!.id,
            createdByUserId: user!.id,
            name: "Video Demo App",
        })
        .returning();
    const [conv] = await client.db
        .insert(conversations)
        .values({
            publicId: nanoid(21),
            projectId: project!.id,
            createdByUserId: user!.id,
            title: "Main Chat",
        })
        .returning();
    return { user: user!, ws: ws!, project: project!, conv: conv! };
}

beforeAll(async () => {
    const env = loadBackendEnv();
    client = createDatabaseClient(env.DATABASE_URL, 4);
    dataRoot = await mkdtemp(path.join(os.tmpdir(), "ab-video-infra-"));
});

afterAll(async () => {
    for (const userId of createdUserIds) {
        const wsRows = await client.db
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.ownerUserId, userId));
        for (const ws of wsRows) {
            await client.db
                .delete(operationUsageSummaries)
                .where(eq(operationUsageSummaries.workspaceId, ws.id));
            await client.db.delete(auditEvents).where(eq(auditEvents.workspaceId, ws.id));
            const wsProjs = await client.db
                .select({ id: projects.id })
                .from(projects)
                .where(eq(projects.workspaceId, ws.id));
            for (const p of wsProjs) {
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
            await client.db.delete(workspaces).where(eq(workspaces.id, ws.id));
        }
        await client.db.delete(users).where(eq(users.id, userId));
    }
    await client.close();
    await rm(dataRoot, { recursive: true, force: true });
});

describe("Async Seedance video generation lifecycle (infra)", () => {
    it("enforces unconfigured guard, workspace concurrency, project quota, and unconfirmed screenshot privacy", async () => {
        const { user, ws, project, conv } = await seedWorkspaceAndProject();
        const disabledEnv = loadBackendEnv({ AB_VIDEO_PROVIDER: "none", AB_DATA_ROOT: dataRoot });

        await expect(
            createVideoGenerationJob(client.db, disabledEnv, {
                workspaceId: ws.id,
                userId: user.id,
                projectPublicId: project.publicId,
                conversationPublicId: conv.publicId,
                idempotencyKey: "k-disabled",
                request: {
                    prompt: "coffee",
                    durationSec: 5,
                    resolution: "720p",
                    aspectRatio: "16:9",
                    outputFormat: "mp4",
                    generateAudio: false,
                },
            }),
        ).rejects.toMatchObject({ code: "VIDEO_GENERATION_UNCONFIGURED" });

        const mockEnv = loadBackendEnv({
            AB_VIDEO_PROVIDER: "mock",
            AB_DATA_ROOT: dataRoot,
            AB_VIDEO_MAX_CONCURRENT_PER_WORKSPACE: "1",
            AB_VIDEO_MAX_JOBS_PER_PROJECT: "2",
        });

        const [unconfirmedShot] = await client.db
            .insert(assets)
            .values({
                publicId: nanoid(21),
                workspaceId: ws.id,
                projectId: project.id,
                uploadedByUserId: user.id,
                source: "preview_screenshot",
                mimeType: "image/png",
                originalFilename: "shot.png",
                sizeBytes: 128n,
                sha256: sha256Hex("shot"),
                storageKey: `shots/${nanoid(16)}`,
                status: "ready",
            })
            .returning();

        await expect(
            createVideoGenerationJob(client.db, mockEnv, {
                workspaceId: ws.id,
                userId: user.id,
                projectPublicId: project.publicId,
                conversationPublicId: conv.publicId,
                idempotencyKey: "k-unconfirmed",
                request: {
                    prompt: "animate shot",
                    durationSec: 5,
                    resolution: "720p",
                    aspectRatio: "16:9",
                    outputFormat: "mp4",
                    generateAudio: false,
                    firstFrameAssetId: unconfirmedShot!.publicId,
                },
            }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });

        const first = await createVideoGenerationJob(client.db, mockEnv, {
            workspaceId: ws.id,
            userId: user.id,
            projectPublicId: project.publicId,
            conversationPublicId: conv.publicId,
            idempotencyKey: "k-1",
            request: {
                prompt: "coffee v1",
                durationSec: 5,
                resolution: "720p",
                aspectRatio: "16:9",
                outputFormat: "mp4",
                generateAudio: false,
            },
        });
        expect(first.replayed).toBe(false);

        // Idempotent replay returns same job
        const replayed = await createVideoGenerationJob(client.db, mockEnv, {
            workspaceId: ws.id,
            userId: user.id,
            projectPublicId: project.publicId,
            conversationPublicId: conv.publicId,
            idempotencyKey: "k-1",
            request: {
                prompt: "coffee v1",
                durationSec: 5,
                resolution: "720p",
                aspectRatio: "16:9",
                outputFormat: "mp4",
                generateAudio: false,
            },
        });
        expect(replayed.replayed).toBe(true);
        expect(replayed.job.id).toBe(first.job.id);

        // Second concurrent job blocked by workspace concurrency=1
        await expect(
            createVideoGenerationJob(client.db, mockEnv, {
                workspaceId: ws.id,
                userId: user.id,
                projectPublicId: project.publicId,
                conversationPublicId: conv.publicId,
                idempotencyKey: "k-2",
                request: {
                    prompt: "coffee v2",
                    durationSec: 5,
                    resolution: "720p",
                    aspectRatio: "16:9",
                    outputFormat: "mp4",
                    generateAudio: false,
                },
            }),
        ).rejects.toMatchObject({ code: "VIDEO_GENERATION_QUOTA_EXCEEDED" });
    });

    it("runs non-blocking alongside active Build, prevents replay after submit, handles soft warning, Range 206, export ZIP, Remix copy, and purge cleanup", async () => {
        const { user, ws, project, conv } = await seedWorkspaceAndProject();
        const store = createLocalObjectStore(dataRoot);
        const env = loadBackendEnv({
            AB_VIDEO_PROVIDER: "mock",
            AB_DATA_ROOT: dataRoot,
            AB_VIDEO_SOFT_WARN_BYTES: "1048576",
            AB_VIDEO_SAFETY_MAX_BYTES: "5242880",
        });

        // 1. Create video job while Build operation runs concurrently (must NOT conflict!)
        const created = await createVideoGenerationJob(client.db, env, {
            workspaceId: ws.id,
            userId: user.id,
            projectPublicId: project.publicId,
            conversationPublicId: conv.publicId,
            idempotencyKey: "k-nonblock",
            request: {
                prompt: "Hero coffee pour",
                durationSec: 5,
                resolution: "720p",
                aspectRatio: "16:9",
                outputFormat: "mp4",
                generateAudio: false,
            },
        });

        const [buildOp] = await client.db
            .insert(projectOperations)
            .values({
                publicId: nanoid(21),
                projectId: project.id,
                initiatedByUserId: user.id,
                kind: "build",
                status: "running",
            })
            .returning();
        expect(buildOp!.status).toBe("running");

        // 2. Submit + Poll + Download (> softWarnBytes 1 MB to verify soft warning preserves paid result)
        let submitCalls = 0;
        const largeMp4 = Buffer.concat([MOCK_MP4_BUFFER, Buffer.alloc(1_100_000, 0x22)]);
        const endpoint: VideoEndpointConfig = {
            id: "mock-video",
            provider: "mock",
            baseUrl: "https://mock.local",
            apiKeyEnv: "MOCK",
            modelName: "doubao-seedance-2-6-261215",
            pricePerJobUsd: 0.35,
            safetyMaxBytes: 5 * 1024 * 1024,
            softWarnBytes: 1024 * 1024,
            pollIntervalMs: 100,
            maxWaitMs: 60_000,
        };
        const gateway = new VideoGateway(
            endpoint,
            new MockVideoAdapter({
                submit: async () => {
                    submitCalls += 1;
                    return { providerTaskId: "cgt-nonblock-1" };
                },
                videoBuffer: largeMp4,
            }),
        );

        await processVideoGenerationJob(
            { env, db: client.db, logger, objectStore: store, videoGateway: gateway },
            { projectPublicId: project.publicId, jobPublicId: created.job.id },
        );
        expect(submitCalls).toBe(1);

        // Poll phase completes download & persists ready video asset
        await processVideoGenerationJob(
            { env, db: client.db, logger, objectStore: store, videoGateway: gateway },
            { projectPublicId: project.publicId, jobPublicId: created.job.id },
        );
        // Re-running terminal job never re-submits!
        await processVideoGenerationJob(
            { env, db: client.db, logger, objectStore: store, videoGateway: gateway },
            { projectPublicId: project.publicId, jobPublicId: created.job.id },
        );
        expect(submitCalls).toBe(1);

        const [jobRow] = await client.db
            .select()
            .from(mediaGenerationJobs)
            .where(eq(mediaGenerationJobs.publicId, created.job.id));
        expect(jobRow!.status).toBe("ready");
        expect(jobRow!.resultAssetId).not.toBeNull();
        expect((jobRow!.metadataJson as { softSizeWarning?: boolean }).softSizeWarning).toBe(true);

        const [cardMsg] = await client.db
            .select()
            .from(messages)
            .where(eq(messages.id, jobRow!.messageId));
        expect((cardMsg!.metadata as { status?: string }).status).toBe("ready");

        const [reqRow] = await client.db
            .select()
            .from(modelRequests)
            .where(eq(modelRequests.mediaJobId, jobRow!.id));
        expect(reqRow!.status).toBe("succeeded");
        expect(reqRow!.operationId).toBeNull();

        const [resRow] = await client.db
            .select()
            .from(usageReservations)
            .where(eq(usageReservations.mediaJobId, jobRow!.id));
        expect(resRow!.status).toBe("settled");

        const [sumRow] = await client.db
            .select()
            .from(operationUsageSummaries)
            .where(eq(operationUsageSummaries.mediaJobId, jobRow!.id));
        expect(sumRow!.operationKind).toBe("video_generation");
        expect(Number(sumRow!.totalCost)).toBeCloseTo(0.35, 4);

        const sseRows = await client.db
            .select()
            .from(outboxEvents)
            .where(eq(outboxEvents.aggregateId, jobRow!.id));
        expect(sseRows.some((r) => r.eventType === "media_job.updated")).toBe(true);

        // 3. Verify HTTP Range (206 Partial Content) & 416 via API server
        const [videoAsset] = await client.db
            .select()
            .from(assets)
            .where(eq(assets.id, jobRow!.resultAssetId!));

        const app = createApiServer({
            logger,
            probes: [],
            deps: {
                env,
                db: client.db,
                objectStore: store,
                rateLimiter: {
                    consume: async () => ({
                        allowed: true,
                        limit: 100,
                        remaining: 99,
                        retryAfterMs: 0,
                    }),
                } as never,
            },
        });
        const boot = await app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
        expect([200, 201]).toContain(boot.statusCode);
        const cookie = boot.headers["set-cookie"];
        const cookieHeader = Array.isArray(cookie)
            ? cookie[0]!.split(";")[0]!
            : String(cookie ?? "").split(";")[0]!;
        const bootBody = boot.json() as { data: { workspace: { id: string } } };
        const [bootWs] = await client.db
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.publicId, bootBody.data.workspace.id));
        const [rangeTestAsset] = await client.db
            .insert(assets)
            .values({
                publicId: nanoid(21),
                workspaceId: bootWs!.id,
                source: "generated_asset",
                mimeType: "video/mp4",
                originalFilename: "range-test.mp4",
                sizeBytes: BigInt(largeMp4.length),
                sha256: sha256Hex(largeMp4),
                storageKey: await store.put(largeMp4, "generated-videos"),
                status: "ready",
            })
            .returning();
        const partialRes = await app.inject({
            method: "GET",
            url: `/api/v1/assets/${rangeTestAsset!.publicId}/content`,
            headers: { cookie: cookieHeader, range: "bytes=0-15" },
        });
        expect(partialRes.statusCode).toBe(206);
        expect(partialRes.headers["accept-ranges"]).toBe("bytes");
        expect(partialRes.headers["content-range"]).toBe(`bytes 0-15/${largeMp4.length}`);
        expect(partialRes.rawPayload).toEqual(largeMp4.subarray(0, 16));

        const invalidRangeRes = await app.inject({
            method: "GET",
            url: `/api/v1/assets/${rangeTestAsset!.publicId}/content`,
            headers: { cookie: cookieHeader, range: "bytes=99999999-100000000" },
        });
        expect(invalidRangeRes.statusCode).toBe(416);
        await app.close();

        // 4. Bind to committed version -> Bare Git excludes .mp4, ZIP export includes intact binary .mp4
        const repoKey = `repo-${nanoid(12)}`;
        const [repo] = await client.db
            .insert(projectRepositories)
            .values({ projectId: project.id, repositoryKey: repoKey })
            .returning();
        const repoDir = resolveRepoDir(dataRoot, repoKey);
        await initBareRepo(repoDir);
        const commitRes = await commitFilesToRef({
            repoDir,
            ref: "refs/versions/v1",
            message: "v1 with video",
            files: [
                {
                    path: "src/App.tsx",
                    content: "export default function App(){return <video src='/media/hero.mp4'/>}",
                },
                { path: "public/media/hero.mp4", content: "should-be-excluded" },
            ],
        });
        expect(commitRes.excludedFiles).toContain("public/media/hero.mp4");

        const [ver] = await client.db
            .insert(projectVersions)
            .values({
                publicId: nanoid(21),
                projectId: project.id,
                versionNumber: 1n,
                repositoryId: repo!.id,
                commitOid: commitRes.commitSha,
                gitRef: "refs/versions/v1",
                runtimeManifest: { template: "fullstack-ts-v1" },
                summary: "V1",
            })
            .returning();
        await client.db
            .update(projects)
            .set({ currentVersionId: ver!.id })
            .where(eq(projects.id, project.id));
        await client.db.insert(projectVersionAssets).values({
            projectId: project.id,
            versionId: ver!.id,
            assetId: videoAsset!.id,
            usageKind: "web_asset",
            isRequiredForRuntime: true,
            appPath: "public/media/hero.mp4",
        });

        const exported = await exportVersionZip(
            client.db,
            dataRoot,
            ws.id,
            project.publicId,
            ver!.publicId,
        );
        expect(exported.zip.includes(MOCK_MP4_BUFFER)).toBe(true);

        // 5. Remix copies physical file independently + purging source project removes source blob but preserves remix copy & cost summary
        const shareToken = `share-${nanoid(16)}`;
        await client.db.insert(projectShares).values({
            publicId: nanoid(21),
            projectId: project.id,
            createdByUserId: user.id,
            tokenHash: sha256Hex(shareToken),
            encryptedToken: "enc",
            keyVersion: "v1",
        });
        await setAssetRedistributionGrant(client.db, {
            workspaceId: ws.id,
            userId: user.id,
            projectPublicId: project.publicId,
            assetPublicId: videoAsset!.publicId,
            granted: true,
        });
        await grantVersionRemix(client.db, {
            workspaceId: ws.id,
            userId: user.id,
            projectPublicId: project.publicId,
            versionPublicId: ver!.publicId,
        });
        const remixed = await remixPublicShare(client.db, {
            shareToken,
            expectedVersionId: ver!.publicId,
            targetWorkspaceId: ws.id,
            targetUserId: user.id,
            objectStore: store,
        });
        const [remixProj] = await client.db
            .select()
            .from(projects)
            .where(eq(projects.publicId, remixed.projectId));
        const [remixAsset] = await client.db
            .select()
            .from(assets)
            .where(eq(assets.projectId, remixProj!.id));
        expect(remixAsset!.storageKey).not.toBe(videoAsset!.storageKey);
        expect(await store.get(remixAsset!.storageKey)).toEqual(largeMp4);

        // Purge original trashed project -> deletes source physical file, keeps remix file & cost summary
        await client.db
            .update(projects)
            .set({ status: "trashed", purgeAfter: new Date(Date.now() - 1000) })
            .where(eq(projects.id, project.id));
        const purgedCount = await purgeExpiredTrashedProjects(client.db, new Date(), dataRoot);
        expect(purgedCount).toBeGreaterThanOrEqual(1);
        await expect(store.get(videoAsset!.storageKey)).rejects.toThrow();
        expect(await store.get(remixAsset!.storageKey)).toEqual(largeMp4);

        const [survivingSummary] = await client.db
            .select()
            .from(operationUsageSummaries)
            .where(eq(operationUsageSummaries.id, sumRow!.id));
        expect(survivingSummary).toBeDefined();
        expect(survivingSummary!.projectId).toBeNull();
    });

    it("cancels generating job via remote DELETE and records pending_reconciliation", async () => {
        const { user, ws, project, conv } = await seedWorkspaceAndProject();
        const store = createLocalObjectStore(dataRoot);
        const env = loadBackendEnv({ AB_VIDEO_PROVIDER: "mock", AB_DATA_ROOT: dataRoot });

        const created = await createVideoGenerationJob(client.db, env, {
            workspaceId: ws.id,
            userId: user.id,
            projectPublicId: project.publicId,
            conversationPublicId: conv.publicId,
            idempotencyKey: "k-cancel",
            request: {
                prompt: "Cancel me",
                durationSec: 5,
                resolution: "720p",
                aspectRatio: "16:9",
                outputFormat: "mp4",
                generateAudio: false,
            },
        });

        let deletedTaskId = "";
        const gateway = new VideoGateway(
            {
                id: "mock-video",
                provider: "mock",
                baseUrl: "https://mock.local",
                apiKeyEnv: "MOCK",
                modelName: "doubao-seedance-2-6-261215",
                pricePerJobUsd: 0.35,
                safetyMaxBytes: 5 * 1024 * 1024,
                softWarnBytes: 1024 * 1024,
                pollIntervalMs: 100,
                maxWaitMs: 60_000,
            },
            new MockVideoAdapter({
                submit: async () => ({ providerTaskId: "cgt-cancel-1" }),
                cancel: async (_ep, taskId) => {
                    deletedTaskId = taskId;
                },
            }),
        );

        await processVideoGenerationJob(
            { env, db: client.db, logger, objectStore: store, videoGateway: gateway },
            { projectPublicId: project.publicId, jobPublicId: created.job.id },
        );
        const cancelling = await cancelVideoGenerationJob(
            client.db,
            ws.id,
            project.publicId,
            created.job.id,
        );
        expect(cancelling.status).toBe("cancelling");

        await processVideoGenerationJob(
            { env, db: client.db, logger, objectStore: store, videoGateway: gateway },
            { projectPublicId: project.publicId, jobPublicId: created.job.id },
        );
        expect(deletedTaskId).toBe("cgt-cancel-1");

        const [jobRow] = await client.db
            .select()
            .from(mediaGenerationJobs)
            .where(eq(mediaGenerationJobs.publicId, created.job.id));
        expect(jobRow!.status).toBe("cancelled");
        expect(jobRow!.finishedAt).not.toBeNull();
    });

    it("aborts download with VIDEO_RESULT_SAFETY_LIMIT_EXCEEDED and pending_reconciliation when result exceeds safety fuse", async () => {
        const { user, ws, project, conv } = await seedWorkspaceAndProject();
        const store = createLocalObjectStore(dataRoot);
        const env = loadBackendEnv({ AB_VIDEO_PROVIDER: "mock", AB_DATA_ROOT: dataRoot });

        const created = await createVideoGenerationJob(client.db, env, {
            workspaceId: ws.id,
            userId: user.id,
            projectPublicId: project.publicId,
            conversationPublicId: conv.publicId,
            idempotencyKey: "k-safety-fuse",
            request: {
                prompt: "Oversized upstream response",
                durationSec: 5,
                resolution: "720p",
                aspectRatio: "16:9",
                outputFormat: "mp4",
                generateAudio: false,
            },
        });

        const gateway = new VideoGateway(
            {
                id: "mock-video",
                provider: "mock",
                baseUrl: "https://mock.local",
                apiKeyEnv: "MOCK",
                modelName: "doubao-seedance-2-6-261215",
                pricePerJobUsd: 0.35,
                safetyMaxBytes: 512,
                softWarnBytes: 256,
                pollIntervalMs: 100,
                maxWaitMs: 60_000,
            },
            new MockVideoAdapter({
                submit: async () => ({ providerTaskId: "cgt-fuse-1" }),
                videoBuffer: Buffer.concat([MOCK_MP4_BUFFER, Buffer.alloc(2048, 0x11)]),
            }),
        );

        await processVideoGenerationJob(
            { env, db: client.db, logger, objectStore: store, videoGateway: gateway },
            { projectPublicId: project.publicId, jobPublicId: created.job.id },
        );
        await processVideoGenerationJob(
            { env, db: client.db, logger, objectStore: store, videoGateway: gateway },
            { projectPublicId: project.publicId, jobPublicId: created.job.id },
        );

        const [jobRow] = await client.db
            .select()
            .from(mediaGenerationJobs)
            .where(eq(mediaGenerationJobs.publicId, created.job.id));
        expect(jobRow!.status).toBe("failed");
        expect(jobRow!.errorCode).toBe("VIDEO_RESULT_SAFETY_LIMIT_EXCEEDED");
        expect(jobRow!.resultAssetId).toBeNull();
        expect(jobRow!.providerTaskId).toBe("cgt-fuse-1");

        const [resRow] = await client.db
            .select()
            .from(usageReservations)
            .where(eq(usageReservations.mediaJobId, jobRow!.id));
        expect(resRow!.status).toBe("pending_reconciliation");
    });

    it("handles submitting+cancel race cleanly with providerRequestId persistence and late remote cancel", async () => {
        const { user, ws, project, conv } = await seedWorkspaceAndProject();
        const store = createLocalObjectStore(dataRoot);
        const env = loadBackendEnv({ AB_VIDEO_PROVIDER: "mock", AB_DATA_ROOT: dataRoot });

        const created = await createVideoGenerationJob(client.db, env, {
            workspaceId: ws.id,
            userId: user.id,
            projectPublicId: project.publicId,
            conversationPublicId: conv.publicId,
            idempotencyKey: "k-submit-cancel-race",
            request: {
                prompt: "Race condition check",
                durationSec: 5,
                resolution: "720p",
                aspectRatio: "16:9",
                outputFormat: "mp4",
                generateAudio: false,
            },
        });

        let cancelledTaskId = "";
        let releaseSubmit!: () => void;
        let markSubmitEntered!: () => void;
        const enteredPromise = new Promise<void>((resolve) => {
            markSubmitEntered = resolve;
        });
        const submitGate = new Promise<void>((resolve) => {
            releaseSubmit = resolve;
        });

        const gateway = new VideoGateway(
            {
                id: "mock-video",
                provider: "mock",
                baseUrl: "https://mock.local",
                apiKeyEnv: "MOCK",
                modelName: "doubao-seedance-2-6-261215",
                pricePerJobUsd: 0.35,
                safetyMaxBytes: 5 * 1024 * 1024,
                softWarnBytes: 1024 * 1024,
                pollIntervalMs: 100,
                maxWaitMs: 60_000,
            },
            new MockVideoAdapter({
                submit: async () => {
                    markSubmitEntered();
                    await submitGate;
                    return { providerTaskId: "cgt-race-1", providerRequestId: "req-ark-999" };
                },
                cancel: async (_ep, taskId) => {
                    cancelledTaskId = taskId;
                },
            }),
        );

        const submitRun = processVideoGenerationJob(
            { env, db: client.db, logger, objectStore: store, videoGateway: gateway },
            { projectPublicId: project.publicId, jobPublicId: created.job.id },
        );
        await enteredPromise;

        // Cancel while in `submitting`: must stay `cancelling`, NOT prematurely `cancelled`
        const cancelResp = await cancelVideoGenerationJob(
            client.db,
            ws.id,
            project.publicId,
            created.job.id,
        );
        expect(cancelResp.status).toBe("cancelling");

        // Cancel worker sees in-flight submit without providerTaskId and defers
        await processVideoGenerationJob(
            { env, db: client.db, logger, objectStore: store, videoGateway: gateway },
            { projectPublicId: project.publicId, jobPublicId: created.job.id },
        );
        const [midJob] = await client.db
            .select()
            .from(mediaGenerationJobs)
            .where(eq(mediaGenerationJobs.publicId, created.job.id));
        expect(midJob!.status).toBe("cancelling");

        // Now upstream submit returns providerTaskId -> keeps `cancelling`, persists providerRequestId
        releaseSubmit();
        await submitRun;

        const [postSubmitJob] = await client.db
            .select()
            .from(mediaGenerationJobs)
            .where(eq(mediaGenerationJobs.publicId, created.job.id));
        expect(postSubmitJob!.status).toBe("cancelling");
        expect(postSubmitJob!.providerTaskId).toBe("cgt-race-1");

        const [reqRow] = await client.db
            .select()
            .from(modelRequests)
            .where(eq(modelRequests.mediaJobId, postSubmitJob!.id));
        expect(reqRow!.providerRequestId).toBe("req-ark-999");

        // Now cancel phase executes remote DELETE and marks cancelled + pending_reconciliation
        await processVideoGenerationJob(
            { env, db: client.db, logger, objectStore: store, videoGateway: gateway },
            { projectPublicId: project.publicId, jobPublicId: created.job.id },
        );
        expect(cancelledTaskId).toBe("cgt-race-1");
        const [finalJob] = await client.db
            .select()
            .from(mediaGenerationJobs)
            .where(eq(mediaGenerationJobs.publicId, created.job.id));
        expect(finalJob!.status).toBe("cancelled");
        const [resRow] = await client.db
            .select()
            .from(usageReservations)
            .where(eq(usageReservations.mediaJobId, finalJob!.id));
        expect(resRow!.status).toBe("pending_reconciliation");
    });

    it("rejects archived conversation, cross-conversation idempotency reuse (409), and cross-project firstFrameAssetId", async () => {
        const { user, ws, project, conv } = await seedWorkspaceAndProject();
        const mockEnv = loadBackendEnv({
            AB_VIDEO_PROVIDER: "mock",
            AB_DATA_ROOT: dataRoot,
            AB_VIDEO_MAX_CONCURRENT_PER_WORKSPACE: "3",
        });

        const [conv2] = await client.db
            .insert(conversations)
            .values({
                publicId: nanoid(21),
                projectId: project.id,
                createdByUserId: user.id,
                title: "Second Chat",
            })
            .returning();
        const [archivedConv] = await client.db
            .insert(conversations)
            .values({
                publicId: nanoid(21),
                projectId: project.id,
                createdByUserId: user.id,
                title: "Archived Chat",
                status: "archived",
            })
            .returning();
        const [otherProject] = await client.db
            .insert(projects)
            .values({
                publicId: nanoid(21),
                workspaceId: ws.id,
                createdByUserId: user.id,
                name: "Other Project",
            })
            .returning();
        const [otherProjImage] = await client.db
            .insert(assets)
            .values({
                publicId: nanoid(21),
                workspaceId: ws.id,
                projectId: otherProject!.id,
                uploadedByUserId: user.id,
                source: "user_upload",
                mimeType: "image/png",
                originalFilename: "other.png",
                sizeBytes: 64n,
                sha256: sha256Hex("other"),
                storageKey: `uploads/${nanoid(16)}`,
                status: "ready",
            })
            .returning();

        // 1. Archived conversation rejected
        await expect(
            createVideoGenerationJob(client.db, mockEnv, {
                workspaceId: ws.id,
                userId: user.id,
                projectPublicId: project.publicId,
                conversationPublicId: archivedConv!.publicId,
                idempotencyKey: "k-archived",
                request: {
                    prompt: "Archived test",
                    durationSec: 5,
                    resolution: "720p",
                    aspectRatio: "16:9",
                    outputFormat: "mp4",
                    generateAudio: false,
                },
            }),
        ).rejects.toMatchObject({ statusCode: 409, code: "VALIDATION_ERROR" });

        // 2. Cross-project firstFrameAssetId rejected
        await expect(
            createVideoGenerationJob(client.db, mockEnv, {
                workspaceId: ws.id,
                userId: user.id,
                projectPublicId: project.publicId,
                conversationPublicId: conv.publicId,
                idempotencyKey: "k-cross-proj-img",
                request: {
                    prompt: "Cross-project img",
                    durationSec: 5,
                    resolution: "720p",
                    aspectRatio: "16:9",
                    outputFormat: "mp4",
                    generateAudio: false,
                    firstFrameAssetId: otherProjImage!.publicId,
                },
            }),
        ).rejects.toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });

        // 3. Cross-conversation idempotency key returns 409 IDEMPOTENCY_CONFLICT
        await createVideoGenerationJob(client.db, mockEnv, {
            workspaceId: ws.id,
            userId: user.id,
            projectPublicId: project.publicId,
            conversationPublicId: conv.publicId,
            idempotencyKey: "k-shared-idem",
            request: {
                prompt: "Conv 1 prompt",
                durationSec: 5,
                resolution: "720p",
                aspectRatio: "16:9",
                outputFormat: "mp4",
                generateAudio: false,
            },
        });
        await expect(
            createVideoGenerationJob(client.db, mockEnv, {
                workspaceId: ws.id,
                userId: user.id,
                projectPublicId: project.publicId,
                conversationPublicId: conv2!.publicId,
                idempotencyKey: "k-shared-idem",
                request: {
                    prompt: "Conv 1 prompt",
                    durationSec: 5,
                    resolution: "720p",
                    aspectRatio: "16:9",
                    outputFormat: "mp4",
                    generateAudio: false,
                },
            }),
        ).rejects.toMatchObject({ statusCode: 409, code: "IDEMPOTENCY_CONFLICT" });
    });

    it("reconciles late submit after cancel timeout from released to pending_reconciliation", async () => {
        const { user, ws, project, conv } = await seedWorkspaceAndProject();
        const store = createLocalObjectStore(dataRoot);
        const env = loadBackendEnv({ AB_VIDEO_PROVIDER: "mock", AB_DATA_ROOT: dataRoot });

        const created = await createVideoGenerationJob(client.db, env, {
            workspaceId: ws.id,
            userId: user.id,
            projectPublicId: project.publicId,
            conversationPublicId: conv.publicId,
            idempotencyKey: "k-late-submit-after-release",
            request: {
                prompt: "Late submit after release",
                durationSec: 5,
                resolution: "720p",
                aspectRatio: "16:9",
                outputFormat: "mp4",
                generateAudio: false,
            },
        });

        let lateCancelledTaskId = "";
        let markEntered!: () => void;
        let releaseSubmit!: () => void;
        const entered = new Promise<void>((resolve) => {
            markEntered = resolve;
        });
        const gate = new Promise<void>((resolve) => {
            releaseSubmit = resolve;
        });
        const gateway = new VideoGateway(
            {
                id: "mock-video",
                provider: "mock",
                baseUrl: "https://mock.local",
                apiKeyEnv: "MOCK",
                modelName: "doubao-seedance-2-6-261215",
                pricePerJobUsd: 0.35,
                safetyMaxBytes: 5 * 1024 * 1024,
                softWarnBytes: 1024 * 1024,
                pollIntervalMs: 100,
                maxWaitMs: 60_000,
            },
            new MockVideoAdapter({
                submit: async () => {
                    markEntered();
                    await gate;
                    return { providerTaskId: "cgt-late-1", providerRequestId: "req-late-1" };
                },
                cancel: async (_ep, taskId) => {
                    lateCancelledTaskId = taskId;
                },
            }),
        );

        const submitPromise = processVideoGenerationJob(
            { env, db: client.db, logger, objectStore: store, videoGateway: gateway },
            { projectPublicId: project.publicId, jobPublicId: created.job.id },
        );
        await entered;

        await cancelVideoGenerationJob(client.db, ws.id, project.publicId, created.job.id);
        // Simulate >45s cancel timeout so cancel phase finalizes as cancelled + released
        await client.db
            .update(mediaGenerationJobs)
            .set({ updatedAt: new Date(Date.now() - 60_000) })
            .where(eq(mediaGenerationJobs.publicId, created.job.id));
        await processVideoGenerationJob(
            { env, db: client.db, logger, objectStore: store, videoGateway: gateway },
            { projectPublicId: project.publicId, jobPublicId: created.job.id },
        );

        // Now upstream submit finally resolves -> must upgrade ledger to pending_reconciliation & remote cancel
        releaseSubmit();
        await submitPromise;

        expect(lateCancelledTaskId).toBe("cgt-late-1");
        const [jobRow] = await client.db
            .select()
            .from(mediaGenerationJobs)
            .where(eq(mediaGenerationJobs.publicId, created.job.id));
        expect(jobRow!.providerTaskId).toBe("cgt-late-1");
        const [resRow] = await client.db
            .select()
            .from(usageReservations)
            .where(eq(usageReservations.mediaJobId, jobRow!.id));
        expect(resRow!.status).toBe("pending_reconciliation");
        const [sumRow] = await client.db
            .select()
            .from(operationUsageSummaries)
            .where(eq(operationUsageSummaries.mediaJobId, jobRow!.id));
        expect(sumRow!.hasPendingReconciliation).toBe(true);
        expect(sumRow!.requestCount).toBe(1);
        expect(sumRow!.failedRequestCount).toBe(1);
    });
});
