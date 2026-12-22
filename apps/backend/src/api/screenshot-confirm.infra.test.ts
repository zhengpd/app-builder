import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { describe, expect, it } from "vite-plus/test";
import {
    assets,
    auditEvents,
    operationInteractions,
    projects,
    users,
    workspaces,
} from "../infrastructure/db/schema/index.js";
import { createLocalObjectStore } from "../infrastructure/storage/local-object-store.js";
import {
    createdUserPublicIds,
    extractCookie,
    fx,
    post,
    registerU0aLifecycle,
    seedBuildOperation,
    state,
} from "./u0a-infra-fixtures.js";

registerU0aLifecycle();

const screenshot = {
    contentBase64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/Cj8AAAAASUVORK5CYII=",
    confirmed: true,
};

async function bootstrapScreenshotUser() {
    const boot = await fx.app.inject({ method: "POST", url: "/api/v1/session/bootstrap" });
    createdUserPublicIds.push(boot.json().data.user.id);
    return {
        cookie: extractCookie(boot.headers["set-cookie"], "ab_session"),
        userId: boot.json().data.user.id as string,
    };
}

async function seedScreenshotProject() {
    const session = await bootstrapScreenshotUser();
    state.cookie = session.cookie;
    const [owner] = await fx.dbClient.db
        .select({ userId: users.id, workspaceId: workspaces.id })
        .from(users)
        .innerJoin(workspaces, eq(workspaces.ownerUserId, users.id))
        .where(eq(users.publicId, session.userId));
    return (
        await fx.dbClient.db
            .insert(projects)
            .values({
                publicId: nanoid(),
                createdByUserId: owner!.userId,
                workspaceId: owner!.workspaceId,
                name: "Preview mutations",
            })
            .returning()
    )[0]!;
}

describe("preview mutations (infra)", () => {
    it("records one confirmed screenshot and its operation binding across retries", async () => {
        const project = await seedScreenshotProject();
        const operation = await seedBuildOperation(project.id, project.createdByUserId);
        const url = `/api/v1/projects/${project.publicId}/operations/${operation.publicId}/screenshot-confirm`;

        const cancelled = await post(url, { ...screenshot, confirmed: false });
        expect(cancelled.statusCode).toBe(400);
        const outsider = await post(url, screenshot, {
            cookie: (await bootstrapScreenshotUser()).cookie,
        });
        expect(outsider.statusCode).toBe(404);

        const headers = { "idempotency-key": nanoid() };
        const [created, replayed] = await Promise.all([
            post(url, screenshot, headers),
            post(url, screenshot, headers),
        ]);
        expect(created.statusCode).toBe(201);
        expect(replayed.json()).toEqual(created.json());
        const { assetId, interactionId } = created.json().data;
        const [asset] = await fx.dbClient.db
            .select()
            .from(assets)
            .where(eq(assets.publicId, assetId));
        const [interaction] = await fx.dbClient.db
            .select()
            .from(operationInteractions)
            .where(eq(operationInteractions.publicId, interactionId));
        if (asset) {
            await createLocalObjectStore(fx.env.AB_DATA_ROOT).remove(asset.storageKey);
        }
        expect(asset?.source).toBe("preview_screenshot");
        expect(interaction).toMatchObject({
            kind: "screenshot_confirmation",
            status: "answered",
            projectId: asset?.projectId,
            bindingSnapshot: { screenshot_digest: asset?.sha256 },
        });
    });
    it("admits a single initializer when concurrent requests use distinct idempotency keys", async () => {
        const { publicId: projectId } = await seedScreenshotProject();
        const url = `/api/v1/projects/${projectId}/app-admin/bootstrap`;
        const responses = await Promise.all([
            post(url, { email: "first@example.test", password: "example-first-password" }),
            post(url, { email: "second@example.test", password: "example-second-password" }),
        ]);

        expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([201, 409]);
        const rows = await fx.dbClient.db
            .select({ id: auditEvents.id })
            .from(auditEvents)
            .where(
                and(
                    eq(auditEvents.targetRef, projectId),
                    eq(auditEvents.action, "app_admin_bootstrapped"),
                ),
            );
        expect(rows).toHaveLength(1);
    });
});
