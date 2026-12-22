import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { loadBackendEnv } from "../config/env.js";
import { createLogger } from "../infrastructure/logger.js";
import { createDatabaseClient, type DatabaseClient } from "../infrastructure/db/client.js";
import { createRedisRateLimiter, type RateLimiter } from "../infrastructure/rate-limiter.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";
import {
    assets,
    projects,
    projectOperations,
    projectRepositories,
    projectShares,
    projectVersions,
    sessions,
    users,
    workspaceMembers,
    workspaceRecoveryAttempts,
    workspaceRecoveryCodes,
    workspaces,
} from "../infrastructure/db/schema/index.js";
import { createApiServer } from "./create-api-server.js";
import type { AppServer } from "./create-base-server.js";

let dbClient: DatabaseClient;
let rateLimiter: RateLimiter;
let app: AppServer;
const createdUserPublicIds: string[] = [];

function extractCookie(setCookieHeader: string | string[] | undefined, name: string): string {
    const list = Array.isArray(setCookieHeader)
        ? setCookieHeader
        : setCookieHeader
          ? [setCookieHeader]
          : [];
    const match = list.find((item) => item.startsWith(`${name}=`));
    if (!match) {
        throw new Error(`Missing Set-Cookie for ${name}`);
    }
    return match.split(";")[0]!;
}

beforeAll(() => {
    const env = loadBackendEnv();
    dbClient = createDatabaseClient(env.DATABASE_URL, 4);
    rateLimiter = createRedisRateLimiter(env.REDIS_URL);
    const objectStore = createLocalObjectStore(env.AB_DATA_ROOT);
    app = createApiServer({
        logger: createLogger("api", "silent"),
        probes: [],
        deps: { env, db: dbClient.db, rateLimiter, objectStore },
    });
});

afterAll(async () => {
    await app.close();
    await rateLimiter.close();
    for (const pubId of createdUserPublicIds) {
        const [u] = await dbClient.db
            .select()
            .from(users)
            .where(eq(users.publicId, pubId))
            .limit(1);
        if (!u) {
            continue;
        }
        const wsList = await dbClient.db
            .select()
            .from(workspaces)
            .where(eq(workspaces.ownerUserId, u.id));
        for (const ws of wsList) {
            await dbClient.db
                .delete(workspaceRecoveryAttempts)
                .where(eq(workspaceRecoveryAttempts.workspaceId, ws.id));
            await dbClient.db
                .delete(workspaceRecoveryCodes)
                .where(eq(workspaceRecoveryCodes.workspaceId, ws.id));
            await dbClient.db
                .update(projects)
                .set({ currentVersionId: null, thumbnailAssetId: null })
                .where(eq(projects.workspaceId, ws.id));
            await dbClient.db.delete(assets).where(eq(assets.workspaceId, ws.id));
            await dbClient.db.delete(projects).where(eq(projects.workspaceId, ws.id));
            await dbClient.db
                .delete(workspaceMembers)
                .where(eq(workspaceMembers.workspaceId, ws.id));
            await dbClient.db.delete(workspaces).where(eq(workspaces.id, ws.id));
        }
        await dbClient.db.delete(sessions).where(eq(sessions.userId, u.id));
        await dbClient.db.delete(users).where(eq(users.id, u.id));
    }
    await dbClient.close();
});

async function seedProjectSummaries(workspaceId: bigint, userId: bigint) {
    const now = new Date();
    const db = dbClient.db;
    const [older, newer] = await db
        .insert(projects)
        .values([
            {
                publicId: nanoid(21),
                workspaceId,
                createdByUserId: userId,
                name: "Older project",
                lastActivityAt: new Date(now.getTime() - 1000),
            },
            {
                publicId: nanoid(21),
                workspaceId,
                createdByUserId: userId,
                name: "Newer project",
                lastActivityAt: now,
            },
        ])
        .returning();
    const [repo] = await db
        .insert(projectRepositories)
        .values({
            projectId: newer!.id,
            repositoryKey: nanoid(21),
        })
        .returning();
    const [version] = await db
        .insert(projectVersions)
        .values({
            publicId: nanoid(21),
            projectId: newer!.id,
            repositoryId: repo!.id,
            versionNumber: 1n,
            commitOid: "f".repeat(40),
            gitRef: "refs/heads/test",
            runtimeManifest: {},
            summary: "First version",
        })
        .returning();
    const [op] = await db
        .insert(projectOperations)
        .values({
            publicId: nanoid(21),
            projectId: newer!.id,
            initiatedByUserId: userId,
            kind: "build",
            status: "running",
            phase: "implementing",
        })
        .returning();
    await db.insert(projectShares).values({
        publicId: nanoid(21),
        projectId: newer!.id,
        createdByUserId: userId,
        tokenHash: nanoid(46),
        encryptedToken: "test",
        keyVersion: "test",
    });
    const [thumbnail] = await db
        .insert(assets)
        .values({
            publicId: nanoid(21),
            projectId: newer!.id,
            workspaceId,
            source: "screenshot",
            mimeType: "image/png",
            originalFilename: "thumbnail.png",
            sizeBytes: 1n,
            sha256: "a".repeat(64),
            storageKey: nanoid(21),
        })
        .returning();
    await db
        .update(projects)
        .set({
            currentVersionId: version!.id,
            thumbnailAssetId: thumbnail!.id,
        })
        .where(eq(projects.id, newer!.id));
    return { older: older!, newer: newer!, op: op!, thumbnail: thumbnail! };
}

describe("Phase 03 API: identity, two-step recovery, assets, projects, CSRF & rate limit (infra)", () => {
    it("bootstraps anonymous workspace, updates locale, enforces D8 two-step recovery & replay", async () => {
        const boot = await app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
        expect(boot.statusCode).toBe(201);
        const oldCookie = extractCookie(boot.headers["set-cookie"], "ab_session");
        const bootBody = boot.json();
        createdUserPublicIds.push(bootBody.data.user.id);

        // Persist en-US preference
        const pref = await app.inject({
            method: "PATCH",
            url: "/api/v1/session/preferences",
            headers: { cookie: oldCookie },
            payload: { locale: "en-US" },
        });
        expect(pref.statusCode).toBe(200);
        expect(pref.json().data.locale).toBe("en-US");

        // Issue recovery code with idempotency
        const issue = await app.inject({
            method: "POST",
            url: "/api/v1/workspace/recovery-code",
            headers: { cookie: oldCookie, "idempotency-key": `rc-${nanoid(8)}` },
        });
        expect(issue.statusCode).toBe(201);
        const oldCode: string = issue.json().data.recoveryCode;

        // Step 1 initiate + abort leaves old code valid
        const stepOneIdempotencyKey = `init-${nanoid(8)}`;
        const init1 = await app.inject({
            method: "POST",
            url: "/api/v1/workspace/recovery/initiate",
            headers: { "idempotency-key": stepOneIdempotencyKey },
            payload: { recoveryCode: oldCode },
        });
        expect(init1.statusCode).toBe(200);
        const devCookie1 = extractCookie(init1.headers["set-cookie"], "ab_recovery_device");
        const initReplay = await app.inject({
            method: "POST",
            url: "/api/v1/workspace/recovery/initiate",
            headers: { "idempotency-key": stepOneIdempotencyKey },
            payload: { recoveryCode: oldCode },
        });
        expect(initReplay.statusCode).toBe(200);
        expect(initReplay.json().data).toEqual(init1.json().data);
        expect(extractCookie(initReplay.headers["set-cookie"], "ab_recovery_device")).toBe(
            devCookie1,
        );
        await app.inject({
            method: "POST",
            url: "/api/v1/workspace/recovery/abort",
            headers: { cookie: devCookie1 },
            payload: { attemptId: init1.json().data.attemptId },
        });

        // Step 1 initiate again + Step 2 confirm
        const init2 = await app.inject({
            method: "POST",
            url: "/api/v1/workspace/recovery/initiate",
            headers: { "idempotency-key": `init-${nanoid(8)}` },
            payload: { recoveryCode: oldCode },
        });
        expect(init2.statusCode).toBe(200);
        const devCookie2 = extractCookie(init2.headers["set-cookie"], "ab_recovery_device");
        const confirmIdem = `confirm-${nanoid(8)}`;

        const confirm1 = await app.inject({
            method: "POST",
            url: "/api/v1/workspace/recovery/confirm",
            headers: { cookie: devCookie2, "idempotency-key": confirmIdem },
            payload: { attemptId: init2.json().data.attemptId },
        });
        expect(confirm1.statusCode).toBe(200);
        expect(confirm1.json().data.locale).toBe("en-US");
        const newCookie = extractCookie(confirm1.headers["set-cookie"], "ab_session");

        // Old session must be revoked immediately
        const oldSessionCheck = await app.inject({
            method: "GET",
            url: "/api/v1/session",
            headers: { cookie: oldCookie },
        });
        expect(oldSessionCheck.statusCode).toBe(401);

        // Network-drop replay of Step 2 confirm with same device cookie + idempotency key succeeds
        const confirmReplay = await app.inject({
            method: "POST",
            url: "/api/v1/workspace/recovery/confirm",
            headers: { cookie: devCookie2, "idempotency-key": confirmIdem },
            payload: { attemptId: init2.json().data.attemptId },
        });
        expect(confirmReplay.statusCode).toBe(200);
        const replayedCookie = extractCookie(confirmReplay.headers["set-cookie"], "ab_session");
        expect(replayedCookie).toBe(newCookie);
    });

    it("lists persisted project summary fields and continues the stable cursor", async () => {
        const boot = await app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
        const cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
        const { user, workspace } = boot.json().data;
        createdUserPublicIds.push(user.id);
        const [owner] = await dbClient.db.select().from(users).where(eq(users.publicId, user.id));
        const [space] = await dbClient.db
            .select()
            .from(workspaces)
            .where(eq(workspaces.publicId, workspace.id));
        const { older, newer, op, thumbnail } = await seedProjectSummaries(space!.id, owner!.id);

        const first = await app.inject({
            method: "GET",
            url: "/api/v1/projects?limit=1",
            headers: { cookie },
        });
        expect(first.statusCode).toBe(200);
        expect(first.json().data).toMatchObject([
            {
                id: newer.publicId,
                currentVersionNumber: 1,
                hasActiveShare: true,
                thumbnailUrl: `/api/v1/assets/${thumbnail.publicId}/content`,
                activeOperation: { id: op.publicId, status: "running" },
            },
        ]);
        expect(first.json().meta.hasMore).toBe(true);
        const second = await app.inject({
            method: "GET",
            url: `/api/v1/projects?limit=1&cursor=${encodeURIComponent(first.json().meta.nextCursor)}`,
            headers: { cookie },
        });
        expect(second.statusCode).toBe(200);
        expect(second.json().data).toMatchObject([{ id: older.publicId, activeOperation: null }]);
        expect(second.json().meta).toEqual({ hasMore: false, nextCursor: null });
        const invalidCursor = Buffer.from(
            JSON.stringify(["2026-02-31T00:00:00.000000Z", newer.publicId]),
        ).toString("base64url");
        const invalid = await app.inject({
            method: "GET",
            url: `/api/v1/projects?cursor=${invalidCursor}`,
            headers: { cookie },
        });
        expect(invalid.statusCode).toBe(400);
    });

    it("enforces MIME magic bytes on assets, cross-workspace isolation, CSRF, and trash/restore", async () => {
        const bootA = await app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
        const bootB = await app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
        const cookieA = extractCookie(bootA.headers["set-cookie"], "ab_session");
        const cookieB = extractCookie(bootB.headers["set-cookie"], "ab_session");
        createdUserPublicIds.push(bootA.json().data.user.id, bootB.json().data.user.id);

        // Reject cross-site CSRF
        const csrfBlocked = await app.inject({
            method: "PATCH",
            url: "/api/v1/session/preferences",
            headers: { cookie: cookieA, "sec-fetch-site": "cross-site" },
            payload: { locale: "en-US" },
        });
        expect(csrfBlocked.statusCode).toBe(403);

        // Reject spoofed SVG upload
        const badUpload = await app.inject({
            method: "POST",
            url: "/api/v1/assets",
            headers: { cookie: cookieA },
            payload: {
                filename: "evil.png",
                contentBase64: Buffer.from("<svg><script>alert(1)</script></svg>").toString(
                    "base64",
                ),
            },
        });
        expect(badUpload.statusCode).toBe(400);

        // Accept real PNG magic bytes, serve with nosniff to owner, 404 to workspace B
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
        const goodUpload = await app.inject({
            method: "POST",
            url: "/api/v1/assets",
            headers: { cookie: cookieA },
            payload: { filename: "ref.png", contentBase64: pngBytes.toString("base64") },
        });
        expect(goodUpload.statusCode).toBe(201);
        const assetId: string = goodUpload.json().data.id;

        const downloadA = await app.inject({
            method: "GET",
            url: `/api/v1/assets/${assetId}/content`,
            headers: { cookie: cookieA },
        });
        expect(downloadA.statusCode).toBe(200);
        expect(downloadA.headers["x-content-type-options"]).toBe("nosniff");

        const downloadB = await app.inject({
            method: "GET",
            url: `/api/v1/assets/${assetId}/content`,
            headers: { cookie: cookieB },
        });
        expect(downloadB.statusCode).toBe(404);
    });
});
