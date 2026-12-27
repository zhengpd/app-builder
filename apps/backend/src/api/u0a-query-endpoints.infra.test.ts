import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vite-plus/test";
import {
    demoSessions,
    operationInteractions,
    projectOperations,
    projectVersions,
    projects,
    users,
} from "../infrastructure/db/schema/index.js";
import {
    createdUserPublicIds,
    extractCookie,
    finishOperation,
    fx,
    get,
    insertSucceededBuild,
    insertVersionRow,
    post,
    registerU0aLifecycle,
    seedBuildOperation,
    seedQualityChain,
    seedRepository,
    state,
} from "./u0a-infra-fixtures.js";

registerU0aLifecycle();

describe("U0-A: conversation, operation query, version, preview, app-admin, share endpoints (infra)", () => {
    it("serves workspace snapshot and conversation CRUD with follow-up message flow", async () => {
        const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
        state.cookie = extractCookie(boot.headers["set-cookie"], "ab_session");
        createdUserPublicIds.push(boot.json().data.user.id);

        const submit = await post("/api/v1/projects/submit", {
            prompt: "Build a notes app",
            mode: "build",
        });
        expect(submit.statusCode).toBe(201);
        state.projectId = submit.json().data.projectId;
        state.firstOperationId = submit.json().data.operationId;

        const snapshot = await get(`/api/v1/projects/${state.projectId}`);
        expect(snapshot.statusCode).toBe(200);
        expect(snapshot.json().data.appAdmin).toEqual({
            authEnabled: false,
            hasAdmin: false,
            lastResetAt: null,
        });
        expect(snapshot.json().data.currentVersionId).toBeNull();

        const created = await post(`/api/v1/projects/${state.projectId}/conversations`, {
            title: "Main thread",
        });
        expect(created.statusCode).toBe(201);
        state.conversationId = created.json().data.id;

        const list = await get(`/api/v1/projects/${state.projectId}/conversations`);
        expect(list.json().data.length).toBeGreaterThanOrEqual(2);

        const patched = await fx.app.inject({
            method: "PATCH",
            url: `/api/v1/projects/${state.projectId}/conversations/${state.conversationId}`,
            headers: { cookie: state.cookie },
            payload: { title: "Renamed" },
        });
        expect(patched.json().data.title).toBe("Renamed");

        const empty = await get(
            `/api/v1/projects/${state.projectId}/conversations/${state.conversationId}/messages`,
        );
        expect(empty.json().data).toHaveLength(0);

        const msgUrl = `/api/v1/projects/${state.projectId}/conversations/${state.conversationId}/messages`;
        const blocked = await post(msgUrl, {
            content: "Add tags",
            clientMessageId: "cli-1",
            mode: "build",
            assets: [],
        });
        expect(blocked.statusCode).toBe(409);
        expect(blocked.json().error.code).toBe("PROJECT_WRITE_LOCKED");

        await finishOperation(state.firstOperationId, "failed");
        const accepted = await post(msgUrl, {
            content: "Add tags",
            clientMessageId: "cli-1",
            mode: "build",
            assets: [],
        });
        expect(accepted.statusCode).toBe(202);
        state.followUpOperationId = accepted.json().data.operationId;

        const replay = await post(msgUrl, {
            content: "Add tags",
            clientMessageId: "cli-1",
            mode: "build",
            assets: [],
        });
        expect(replay.statusCode).toBe(202);
        expect(replay.json().data.message.id).toBe(accepted.json().data.message.id);

        const messages = await get(`${msgUrl}?limit=10`);
        expect(messages.json().data).toHaveLength(1);
        expect(messages.json().data[0].operationId).toBe(state.followUpOperationId);

        const requirements = await get(`/api/v1/projects/${state.projectId}/requirements`);
        expect(requirements.statusCode).toBe(200);
        const plans = await get(`/api/v1/projects/${state.projectId}/plans`);
        expect(plans.json().data).toEqual([]);
    });

    it("serves operation detail/steps, retry, and interaction revalidation", async () => {
        await finishOperation(state.followUpOperationId, "failed");
        const detail = await get(
            `/api/v1/projects/${state.projectId}/operations/${state.followUpOperationId}`,
        );
        expect(detail.json().data.status).toBe("failed");
        expect(detail.json().data.detailPurged).toBe(false);

        const steps = await get(
            `/api/v1/projects/${state.projectId}/operations/${state.followUpOperationId}/steps`,
        );
        expect(steps.json().data.steps).toEqual([]);

        const retry = await post(
            `/api/v1/projects/${state.projectId}/operations/${state.followUpOperationId}/retry`,
            {},
        );
        expect(retry.statusCode).toBe(202);
        const retriedId = retry.json().data.operationId;
        const retriedDetail = await get(
            `/api/v1/projects/${state.projectId}/operations/${retriedId}`,
        );
        expect(retriedDetail.json().data.retryOfOperationId).toBe(state.followUpOperationId);
        await finishOperation(retriedId, "failed");

        const [opRow] = await fx.dbClient.db
            .select()
            .from(projectOperations)
            .where(eq(projectOperations.publicId, state.firstOperationId))
            .limit(1);
        const [expired] = await fx.dbClient.db
            .insert(operationInteractions)
            .values({
                publicId: nanoid(21),
                projectId: opRow!.projectId,
                operationId: opRow!.id,
                kind: "clarification",
                blockingScope: "operation",
                status: "expired",
                promptPayload: { q: "Approve?" },
                bindingSnapshot: { rev: 1 },
                expiresAt: new Date(Date.now() - 1000),
                resolvedAt: new Date(),
            })
            .returning();
        await fx.dbClient.db
            .update(projectOperations)
            .set({ status: "waiting_for_user", finishedAt: null })
            .where(eq(projectOperations.id, opRow!.id));
        const { appendOperationEvent } = await import("../domains/operations/operation-service.js");
        await fx.dbClient.db.transaction(async (tx) => {
            await appendOperationEvent(tx, {
                projectId: opRow!.projectId,
                projectPublicId: state.projectId,
                operationId: opRow!.id,
                operationPublicId: state.firstOperationId,
                eventType: "interaction.requested",
                visibility: "user",
                payload: {
                    operationId: state.firstOperationId,
                    interactionId: expired!.publicId,
                    kind: "clarification",
                },
            });
        });
        const revalidated = await post(
            `/api/v1/projects/${state.projectId}/interactions/${expired!.publicId}/revalidate`,
            {},
        );
        expect(revalidated.statusCode).toBe(201);
        expect(revalidated.json().data.status).toBe("pending");
    });

    it("serves version list/tree/file/diff/export, remix assets, and quality", async () => {
        const [project] = await fx.dbClient.db
            .select()
            .from(projects)
            .where(eq(projects.publicId, state.projectId))
            .limit(1);
        const [user] = await fx.dbClient.db
            .select()
            .from(users)
            .where(eq(users.publicId, createdUserPublicIds[0]!))
            .limit(1);
        const { repo, v1Sha, v2Sha } = await seedRepository(project!.id);
        const buildOpOne = await seedBuildOperation(project!.id, user!.id);
        const buildOpTwo = await seedBuildOperation(project!.id, user!.id);
        await insertSucceededBuild({
            projectId: project!.id,
            operationId: buildOpOne.id,
            repositoryId: repo.id,
            commitOid: v1Sha,
        });
        const buildTwo = await insertSucceededBuild({
            projectId: project!.id,
            operationId: buildOpTwo.id,
            repositoryId: repo.id,
            commitOid: v2Sha,
        });
        const v1 = await insertVersionRow({
            projectId: project!.id,
            repositoryId: repo.id,
            operationId: buildOpOne.id,
            commitOid: v1Sha,
            versionNumber: 1n,
            summary: "V1",
        });
        const v2 = await insertVersionRow({
            projectId: project!.id,
            repositoryId: repo.id,
            operationId: buildOpTwo.id,
            commitOid: v2Sha,
            versionNumber: 2n,
            summary: "V2",
            baseVersionId: v1.id,
        });
        const candidate = await seedQualityChain(project!.id, buildOpTwo.id, buildTwo.id, repo.id);
        await fx.dbClient.db
            .update(projectVersions)
            .set({ candidateId: candidate.id })
            .where(eq(projectVersions.id, v2.id));
        await fx.dbClient.db
            .update(projects)
            .set({ currentVersionId: v2.id })
            .where(eq(projects.id, project!.id));
        state.versionOneId = v1.publicId;
        state.versionTwoId = v2.publicId;

        const versions = await get(`/api/v1/projects/${state.projectId}/versions`);
        expect(versions.json().data).toHaveLength(2);
        expect(versions.json().data[0].isCurrent).toBe(true);

        const tree = await get(`/api/v1/projects/${state.projectId}/versions/${v2.publicId}/tree`);
        const paths = tree.json().data.entries.map((e: { path: string }) => e.path);
        expect(paths).toContain("src/app.ts");
        expect(paths).toContain("src/extra.ts");

        const file = await get(
            `/api/v1/projects/${state.projectId}/versions/${v2.publicId}/file?path=src/app.ts`,
        );
        expect(file.json().data.content).toContain("version = 2");

        const diff = await get(
            `/api/v1/projects/${state.projectId}/versions/diff?fromVersionId=${v1.publicId}&toVersionId=${v2.publicId}`,
        );
        const changed = diff.json().data.files.map((f: { path: string }) => f.path);
        expect(changed).toContain("src/app.ts");
        expect(changed).toContain("src/extra.ts");

        const exported = await post(
            `/api/v1/projects/${state.projectId}/versions/${v2.publicId}/export`,
            {},
        );
        expect(exported.statusCode).toBe(200);
        expect(exported.headers["content-type"]).toBe("application/zip");
        expect(exported.rawPayload.subarray(0, 2).toString("utf8")).toBe("PK");

        const remixAssets = await get(
            `/api/v1/projects/${state.projectId}/versions/${v2.publicId}/remix-assets`,
        );
        expect(remixAssets.json().data.assets).toEqual([]);
        expect(remixAssets.json().data.remixEnabled).toBe(false);

        const quality = await get(
            `/api/v1/projects/${state.projectId}/versions/${v2.publicId}/quality`,
        );
        expect(quality.json().data.verdict).toBe("passed");
        expect(quality.json().data.passedCount).toBe(1);
    });

    it("creates preview sessions and manages app admin lifecycle", async () => {
        const session = await post(`/api/v1/projects/${state.projectId}/previews/session`, {
            kind: "owner_current",
        });
        expect(session.statusCode).toBe(201);
        expect(session.json().data.status).toBe("sleeping");
        expect(session.json().data.originUrl).toContain(".localhost");
        const previewId = session.json().data.previewId;

        const detail = await get(`/api/v1/projects/${state.projectId}/previews/${previewId}`);
        expect(detail.json().data.previewId).toBe(previewId);

        const historical = await post(`/api/v1/projects/${state.projectId}/previews/session`, {
            kind: "historical",
            versionId: state.versionOneId,
        });
        expect(historical.statusCode).toBe(201);
        expect(historical.json().data.versionId).toBe(state.versionOneId);

        const invalid = await post(`/api/v1/projects/${state.projectId}/previews/session`, {
            kind: "candidate",
        });
        expect(invalid.statusCode).toBe(400);

        const before = await get(`/api/v1/projects/${state.projectId}/app-admin`);
        expect(before.json().data.hasAdmin).toBe(false);
        const bootstrap = await post(`/api/v1/projects/${state.projectId}/app-admin/bootstrap`, {
            email: "admin@example.com",
            password: "super-secret-password",
        });
        expect(bootstrap.statusCode).toBe(201);
        expect(bootstrap.json().data.authEnabled).toBe(true);
        // Runtime records auth in the version manifest once provisioned.
        await fx.dbClient.db
            .update(projectVersions)
            .set({ runtimeManifest: { template: "fullstack-ts-v1", auth: { enabled: true } } })
            .where(eq(projectVersions.publicId, state.versionTwoId));
        const after = await get(`/api/v1/projects/${state.projectId}/app-admin`);
        expect(after.json().data.hasAdmin).toBe(true);
        expect(after.json().data.authEnabled).toBe(true);
        const reset = await post(`/api/v1/projects/${state.projectId}/app-admin/reset`, {
            confirmed: true,
            newPassword: "another-secret-password",
        });
        expect(reset.statusCode).toBe(200);
    });

    it("serves public share info, demo session enter/logout, and remix grant revoke", async () => {
        const share = await post(`/api/v1/projects/${state.projectId}/share`, {});
        expect(share.statusCode).toBe(201);
        state.shareToken = share.json().data.shareToken;

        const info = await fx.app.inject({
            method: "GET",
            url: `/api/v1/public/shares/${state.shareToken}`,
        });
        expect(info.statusCode).toBe(200);
        expect(info.json().data.currentVersionId).toBe(state.versionTwoId);
        expect(info.json().data.remixAllowed).toBe(false);

        const enter = await fx.app.inject({
            method: "POST",
            url: `/api/v1/public/shares/${state.shareToken}/demo-session`,
            payload: {},
        });
        expect(enter.statusCode).toBe(200);
        const visitorCookie = extractCookie(enter.headers["set-cookie"], "ab_demo");

        const logout = await fx.app.inject({
            method: "POST",
            url: `/api/v1/public/shares/${state.shareToken}/demo-session/logout`,
            headers: { cookie: visitorCookie, origin: fx.env.AB_APP_ORIGIN },
        });
        expect(logout.statusCode).toBe(200);
        expect(logout.json().data.autoLoginSuppressed).toBe(true);

        const revoked = await fx.app.inject({
            method: "DELETE",
            url: `/api/v1/projects/${state.projectId}/share/remix-grant`,
            headers: { cookie: state.cookie },
        });
        expect(revoked.statusCode).toBe(200);
        expect(revoked.json().data.revoked).toBe(true);
    });

    it("keeps a visitor session isolated when its share is replaced and invalidates the old URL", async () => {
        const oldToken = state.shareToken;
        const first = await enterVisitorDemo(oldToken);
        const cookie = extractCookie(first.headers["set-cookie"], "ab_demo");
        const original = first.json().data.demoSessionId;
        const repeat = await enterVisitorDemo(oldToken, cookie);
        expect(repeat.json().data.demoSessionId).toBe(original);

        const renewed = await post(`/api/v1/projects/${state.projectId}/share`, {});
        expect(renewed.statusCode).toBe(201);
        state.shareToken = renewed.json().data.shareToken;
        const second = await enterVisitorDemo(state.shareToken, cookie);
        expect(second.statusCode).toBe(200);
        expect(second.json().data.demoSessionId).not.toBe(original);
        const revoked = await enterVisitorDemo(oldToken, cookie);
        expect(revoked.statusCode).toBe(410);
    });

    it("keeps logout suppressed until reentry and refreshes a cleaned demo environment", async () => {
        const token = state.shareToken;
        const first = await enterVisitorDemo(token);
        const cookie = extractCookie(first.headers["set-cookie"], "ab_demo");
        const demoId = first.json().data.demoSessionId;
        const logout = await fx.app.inject({
            method: "POST",
            url: `/api/v1/public/shares/${token}/demo-session/logout`,
            headers: { cookie, origin: fx.env.AB_APP_ORIGIN },
        });
        expect(logout.statusCode).toBe(200);
        const suppressed = await enterVisitorDemo(token, cookie);
        expect(suppressed.json().data.autoLoginSuppressed).toBe(true);
        const reentered = await enterVisitorDemo(token, cookie, true);
        expect(reentered.json().data).toMatchObject({
            demoSessionId: demoId,
            autoLoginSuppressed: false,
        });
        expect(reentered.json().data.previewUrl).toContain("/__ab/exchange?ticket=");

        const [prior] = await fx.dbClient.db
            .update(demoSessions)
            .set({ status: "cleaned" })
            .where(eq(demoSessions.publicId, demoId))
            .returning();
        const reset = await enterVisitorDemo(token, cookie);
        expect(reset.json().data.reset).toBe(true);
        const [current] = await fx.dbClient.db
            .select()
            .from(demoSessions)
            .where(eq(demoSessions.publicId, reset.json().data.demoSessionId));
        expect(current?.environmentId).toBeDefined();
        expect(current?.environmentId).not.toBe(prior?.environmentId);
    });

    it("creates a separate demo environment when the published version changes", async () => {
        const token = state.shareToken;
        const first = await enterVisitorDemo(token);
        const cookie = extractCookie(first.headers["set-cookie"], "ab_demo");
        const [before] = await fx.dbClient.db
            .select()
            .from(demoSessions)
            .where(eq(demoSessions.publicId, first.json().data.demoSessionId));
        const [version] = await fx.dbClient.db
            .select()
            .from(projectVersions)
            .where(eq(projectVersions.publicId, state.versionOneId));
        await fx.dbClient.db
            .update(projects)
            .set({ currentVersionId: version!.id })
            .where(eq(projects.publicId, state.projectId));

        const next = await enterVisitorDemo(token, cookie);
        expect(next.statusCode).toBe(200);
        const [after] = await fx.dbClient.db
            .select()
            .from(demoSessions)
            .where(eq(demoSessions.publicId, next.json().data.demoSessionId));
        expect(after?.versionId).toBe(version!.id);
        expect(after?.environmentId).toBeDefined();
        expect(after?.environmentId).not.toBe(before?.environmentId);
    });
});

function enterVisitorDemo(shareToken: string, cookie?: string, reenter = false) {
    const headers = { origin: fx.env.AB_APP_ORIGIN, ...(cookie && { cookie }) };
    return fx.app.inject({
        method: "POST",
        url: `/api/v1/public/shares/${shareToken}/demo-session`,
        headers,
        payload: { reenter },
    });
}
