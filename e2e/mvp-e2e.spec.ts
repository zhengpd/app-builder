import { expect, test } from "@playwright/test";

test.describe("App Builder MVP full-stack browser E2E", () => {
    test("navigates Home, Workspace, Recovery, and Public Share with bilingual preservation", async ({
        page,
    }) => {
        await page.goto("/");
        await expect(page.getByTestId("hero-title")).toBeVisible();

        const promptInput = page.getByTestId("prompt-input");
        await promptInput.fill("Build an inventory tracker with role-based permissions");
        await page.getByTestId("locale-toggle").click();
        await expect(promptInput).toHaveValue(
            "Build an inventory tracker with role-based permissions",
        );

        // Workspace route renders conversation feedback, HITL, and Steer/Interrupt controls
        await page.goto("/projects/proj_e2e_demo");
        await expect(page.getByTestId("phase-progress")).toBeVisible();
        await expect(page.getByTestId("hitl-card")).toBeVisible();
        await expect(page.getByTestId("interrupt-btn")).toBeVisible();
        await expect(page.getByTestId("stop-btn")).toBeVisible();
        await expect(page.getByTestId("mode-steer")).toBeVisible();
        await expect(page.getByTestId("mode-append")).toBeVisible();

        // Recovery route renders Step 1 verification
        await page.goto("/recover");
        await expect(page.locator("h1")).toBeVisible();

        // Public Share route renders isolated visitor demo shell
        await page.goto("/s/demo-share-token");
        await expect(page.locator("header")).toBeVisible();
    });
});
