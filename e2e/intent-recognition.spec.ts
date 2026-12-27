import { expect, test, type Page } from "@playwright/test";
const dataQuestion = "数据如何保存？";
const dataAnswer = "任务数据会保存在应用自己的存储中。";
const ownershipRequest = "每人只能看到自己的任务，现有任务的归属还不明确。";
const ownershipQuestion = "历史任务应当归属于哪位用户？";
const publicAccessRequirement = "公开工具不得要求登录。";
const loginRequest = "给公开工具增加强制登录。";
const planRequest = "Build a board.";
const planSummary = "Plan the task board and verify adding and moving tasks.";

interface Submission {
    projectId: string;
    operationId: string;
}

async function submitProject(page: Page, prompt: string, mode: "plan" | "build") {
    await expect(await page.request.post("/__e2e/session")).toBeOK();
    await page.goto("/");
    if (mode === "plan") {
        await page.getByRole("button", { name: /^(Plan|先出计划)$/ }).click();
    }
    await page.getByTestId("prompt-input").fill(prompt);
    const submitted = page.waitForResponse(
        (response) =>
            response.url().endsWith("/api/v1/projects/submit") &&
            response.request().method() === "POST",
    );
    await page.locator('button[type="submit"]').first().click();
    const response = await submitted;
    expect(response.status()).toBe(201);
    expect(response.request().postDataJSON().mode).toBe(mode);
    const { data } = (await response.json()) as { data: Submission };
    await expect(page).toHaveURL(new RegExp(`/projects/${data.projectId}$`));
    return data;
}

async function executeIntent(page: Page, { projectId, operationId }: Submission) {
    const response = await page.request.post(
        `/__e2e/projects/${projectId}/operations/${operationId}/execute-intent`,
    );
    await expect(response).toBeOK();
    const { data } = await response.json();
    await page.reload();
    return data;
}

async function expectWriterReleased(page: Page) {
    const composer = page.getByTestId("workspace-composer");
    await composer.fill("Add search");
    const submitted = page.waitForResponse(
        (response) =>
            response.url().endsWith("/messages") && response.request().method() === "POST",
    );
    await page.getByRole("button", { name: /^(Send|发送)$/ }).click();
    const response = await submitted;
    expect(response.request().postDataJSON().mode).toBe("build");
    expect(response.status()).toBe(202);
}

const noBuildEffects = { artifacts: [], candidates: 0, versions: 0, provisions: 0 };

for (const mode of ["plan", "build"] as const) {
    test(`a pure question in ${mode} answers without creating a plan, sandbox, candidate or version`, async ({
        page,
    }) => {
        const operation = await submitProject(page, dataQuestion, mode);
        const result = await executeIntent(page, operation);
        expect(result).toMatchObject({
            ...noBuildEffects,
            operation: { status: "succeeded", errorCode: null },
            interactions: [],
            modelCalls: ["coding"],
        });
        await expect(page.getByText(dataAnswer, { exact: true })).toBeVisible();
        if (mode === "build") await expectWriterReleased(page);
    });
}

test("unknown historical task ownership requires clarification before building", async ({
    page,
}) => {
    const operation = await submitProject(page, ownershipRequest, "build");
    expect(await executeIntent(page, operation)).toMatchObject({
        ...noBuildEffects,
        operation: { status: "waiting_for_user", errorCode: null },
        interactions: [{ kind: "clarification", status: "pending" }],
        modelCalls: ["impact_analysis"],
    });
    await expect(page.getByTestId("hitl-card")).toContainText(ownershipQuestion);
    await expect(
        page.getByTestId("hitl-card").getByRole("button", { name: /^(拒绝|Reject)$/ }),
    ).toHaveCount(0);
});

test("a request that conflicts with confirmed public access waits for scope confirmation", async ({
    page,
}) => {
    const operation = await submitProject(page, loginRequest, "build");
    await expect(
        await page.request.post(
            `/__e2e/projects/${operation.projectId}/confirmed-access-requirement`,
        ),
    ).toBeOK();

    expect(await executeIntent(page, operation)).toMatchObject({
        ...noBuildEffects,
        operation: { status: "waiting_for_user", errorCode: null },
        interactions: [{ kind: "scope_change_confirmation", status: "pending" }],
        modelCalls: ["impact_analysis"],
    });
    const confirmation = page.getByTestId("hitl-card");
    await expect(confirmation).toContainText("增加强制登录");
    await expect(confirmation).toContainText(publicAccessRequirement);
});

test("a request to build in plan mode produces a plan through read-only tools", async ({
    page,
}) => {
    const operation = await submitProject(page, planRequest, "plan");
    expect(await executeIntent(page, operation)).toMatchObject({
        ...noBuildEffects,
        artifacts: ["plan"],
        operation: { status: "waiting_for_user", errorCode: null },
        interactions: [{ kind: "plan_approval", status: "pending" }],
        modelCalls: ["planning"],
    });
    await expect(page.getByText(planSummary, { exact: true }).first()).toBeVisible();
});
