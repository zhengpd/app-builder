import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const prompt = "Build an inventory tracker with role-based permissions";

interface ProjectOperation {
    projectId: string;
    operationId: string;
}

async function createWorkspaceProject(page: Page): Promise<ProjectOperation> {
    await expect(await page.request.post("/__e2e/session")).toBeOK();
    await page.goto("/");
    await expect(page.getByTestId("hero-title")).toBeVisible();

    const promptInput = page.getByTestId("prompt-input");
    await promptInput.fill(prompt);
    await page.getByTestId("locale-toggle").click();
    await expect(promptInput).toHaveValue(prompt);

    const submitted = page.waitForResponse(
        (response) =>
            response.url().endsWith("/api/v1/projects/submit") &&
            response.request().method() === "POST",
    );
    await page.locator('button[type="submit"]').first().click();
    const result = await submitted;
    expect(result.status()).toBe(201);
    const { data } = (await result.json()) as { data: ProjectOperation };
    await expect(page).toHaveURL(new RegExp(`/projects/${data.projectId}$`));
    return data;
}

async function verifyWorkspaceApproval(page: Page, { projectId, operationId }: ProjectOperation) {
    await expect(
        await page.request.post(`/__e2e/projects/${projectId}/operations/${operationId}/approval`),
    ).toBeOK();
    await page.reload();
    await expect(page.getByTestId("phase-progress")).toBeVisible();
    await expect(page.getByTestId("hitl-card")).toBeVisible();
    await expect(page.getByTestId("interrupt-btn")).toBeVisible();
    await expect(page.getByTestId("stop-btn")).toBeVisible();
    await expect(page.getByTestId("mode-steer")).toBeVisible();
    await expect(page.getByTestId("mode-append")).toBeVisible();

    const composer = page.getByTestId("workspace-composer");
    await composer.fill("Add CSV export to inventory table");
    await page.getByTestId("locale-toggle").click();
    await expect(composer).toHaveValue("Add CSV export to inventory table");
    await expect(page.getByRole("tab")).toHaveCount(4);
}

async function recoverWorkspace(page: Page) {
    const issued = await page.request.post("/api/v1/workspace/recovery-code", {
        headers: { "Idempotency-Key": randomUUID() },
    });
    await expect(issued).toBeOK();
    const { data } = (await issued.json()) as { data: { recoveryCode: string } };
    await page.goto("/recover");
    await expect(page.locator("h1")).toBeVisible();
    await page.getByTestId("recovery-old-code-input").fill(data.recoveryCode);
    const initiate = page.waitForResponse((response) =>
        response.url().endsWith("/api/v1/workspace/recovery/initiate"),
    );
    await page.locator('button[type="submit"]').click();
    expect((await initiate).ok()).toBe(true);
    await page.getByRole("checkbox").check();
    const confirm = page.waitForResponse((response) =>
        response.url().endsWith("/api/v1/workspace/recovery/confirm"),
    );
    await page.getByRole("button", { name: /confirm workspace switch|确认切换到该空间/i }).click();
    expect((await confirm).ok()).toBe(true);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("link", { name: prompt })).toBeVisible();
}

async function verifyPublicShare(page: Page, projectId: string) {
    await expect(await page.request.post(`/__e2e/projects/${projectId}/delivery`)).toBeOK();
    const response = await page.request.post(`/api/v1/projects/${projectId}/share`, {
        data: { expiresIn: "7d" },
        headers: { "Idempotency-Key": randomUUID() },
    });
    await expect(response).toBeOK();
    const { data } = (await response.json()) as { data: { shareUrl: string } };
    await page.goto(data.shareUrl);
    await expect(page.locator("header")).toBeVisible();
    await expect(page.getByText(/V1$/)).toBeVisible();

    await expect(await page.request.delete(`/api/v1/projects/${projectId}/share`)).toBeOK();
    await page.reload();
    await expect(page.getByRole("alert")).toContainText(/revoked|撤销/i);
}

test("real workspace retains bilingual drafts and renders its live approval and operation controls", async ({
    page,
}) => {
    const project = await createWorkspaceProject(page);
    await verifyWorkspaceApproval(page, project);
});

test("a submitted workspace can be recovered and its public share can be revoked", async ({
    page,
}) => {
    const project = await createWorkspaceProject(page);
    await recoverWorkspace(page);
    await verifyPublicShare(page, project.projectId);
});
