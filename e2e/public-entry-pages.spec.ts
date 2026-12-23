import { expect, test, type Page } from "@playwright/test";

async function mockWorkspaceSession(page: Page) {
    await page.route("**/api/v1/session/bootstrap", (route) =>
        route.fulfill({
            json: {
                data: {
                    user: { id: "user_test", kind: "anonymous", locale: "en-US" },
                    workspace: { id: "ws_test", name: "Test workspace", hasRecoveryCode: true },
                },
            },
        }),
    );
}

test("homepage submits a Plan and opens the returned project", async ({ page }) => {
    await mockWorkspaceSession(page);
    await page.route("**/api/v1/projects?*", (route) => route.fulfill({ json: { data: [] } }));
    await page.route("**/api/v1/projects/submit", async (route) => {
        expect(route.request().postDataJSON()).toEqual({
            prompt: "Build an inventory app",
            mode: "plan",
            assets: [],
        });
        expect(route.request().headers()["idempotency-key"]).toBeTruthy();
        await route.fulfill({ status: 201, json: { data: { projectId: "proj_created" } } });
    });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "My projects" })).toBeVisible();
    await page.getByTestId("prompt-input").fill("Build an inventory app");
    await page.getByRole("button", { name: "Plan", exact: true }).click();
    await page.locator('button[type="submit"]').click();
    await expect(page).toHaveURL(/\/projects\/proj_created$/);
});

test("recovery confirms only after saving and reuses the key after a dropped response", async ({
    page,
}) => {
    await mockWorkspaceSession(page);
    const keys: string[] = [];
    await page.route("**/api/v1/workspace/recovery/initiate", (route) =>
        route.fulfill({
            json: {
                data: {
                    attemptId: "attempt_test",
                    pendingNewCode: "AB-TEST-ONLY",
                    expiresAt: "2099-01-01T00:00:00.000Z",
                },
            },
        }),
    );
    await page.route("**/api/v1/workspace/recovery/confirm", async (route) => {
        keys.push(route.request().headers()["idempotency-key"] ?? "");
        expect(route.request().postDataJSON()).toEqual({ attemptId: "attempt_test" });
        if (keys.length === 1) {
            await route.abort("failed");
        } else {
            await route.fulfill({
                json: {
                    data: {
                        workspaceId: "ws_test",
                        locale: "zh-CN",
                        confirmedAt: "2026-01-01T00:00:00.000Z",
                    },
                },
            });
        }
    });
    await page.goto("/recover");
    await page.getByTestId("recovery-old-code-input").fill("AB-OLD-TEST");
    await page.getByRole("button", { name: "Verify & Generate New Code" }).click();
    const confirm = page.getByRole("button", { name: "Confirm Workspace Switch" });
    await expect(confirm).toBeDisabled();
    await page.getByRole("checkbox").check();
    await confirm.click();
    await expect(page.getByRole("alert")).toBeVisible();
    await page.getByRole("button", { name: "Retry Claim Result" }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByTestId("hero-title")).toHaveText("描述你想构建的应用");
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[0]).toBe(keys[1]);
});

test("public share uses public metadata and handles revoked links", async ({ page }) => {
    await mockWorkspaceSession(page);
    await page.route("**/api/v1/public/shares/share_test", (route) =>
        route.fulfill({
            json: {
                data: {
                    title: "Inventory Demo",
                    currentVersionNumber: 3,
                    currentVersionId: "ver_3",
                    remixAllowed: false,
                    expiresAt: null,
                },
            },
        }),
    );
    await page.route("**/api/v1/public/shares/share_expired", (route) =>
        route.fulfill({
            status: 410,
            json: {
                error: {
                    code: "SHARE_REVOKED_OR_EXPIRED",
                    message: "Expired",
                    retryable: false,
                    traceId: "trace_test",
                },
            },
        }),
    );
    await page.goto("/s/share_test");
    await expect(page.getByRole("heading", { name: "Inventory Demo" })).toBeVisible();
    await expect(page.getByText("Version V3")).toBeVisible();
    await expect(page.getByRole("button", { name: "Remix to My Workspace" })).toHaveCount(0);
    await expect(page.locator("iframe")).toHaveCount(0);
    await page.goto("/s/share_expired");
    await expect(page.getByRole("alert")).toHaveText(
        "This public share link has been revoked or expired.",
    );
});

test("an owner can explicitly rotate an existing recovery code", async ({ page }) => {
    await mockWorkspaceSession(page);
    await page.route("**/api/v1/projects?*", (route) => route.fulfill({ json: { data: [] } }));
    await page.route("**/api/v1/workspace/recovery-code", (route) => {
        expect(route.request().headers()["idempotency-key"]).toBeTruthy();
        return route.fulfill({
            status: 201,
            json: {
                data: {
                    recoveryCode: "AB-ROTATED-TEST",
                    issuedAt: "2026-01-01T00:00:00.000Z",
                },
            },
        });
    });
    await page.goto("/");
    await page.getByRole("button", { name: "Anonymous Space" }).click();
    await page.getByRole("button", { name: "Save a recovery code" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("invalidates the previous code");
    await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(dialog).toContainText("AB-ROTATED-TEST");
    await dialog.getByRole("button", { name: "I have saved it" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("AB-ROTATED-TEST")).toHaveCount(0);
});
