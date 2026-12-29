import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { I18nProvider } from "../../../i18n/i18n-context.js";
import { ProjectConventionsDrawer } from "./project-conventions-drawer.js";

let activeRoot: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
    if (activeRoot) {
        act(() => activeRoot?.unmount());
        activeRoot = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
});

function renderDrawer(locale: "zh-CN" | "en-US" = "zh-CN") {
    container = document.createElement("div");
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
        activeRoot?.render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider initialLocale={locale}>
                    <ProjectConventionsDrawer projectId="prj_demo" onClose={() => {}} />
                </I18nProvider>
            </QueryClientProvider>,
        ),
    );
}

async function flushUi() {
    for (let i = 0; i < 6; i += 1) {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 15));
        });
    }
}

function jsonResponse(data: unknown, status = 200) {
    return new Response(JSON.stringify({ data }), {
        status,
        headers: { "content-type": "application/json" },
    });
}

describe("ProjectConventionsDrawer (Browser Mode)", () => {
    it("renders stratified requirements, explicit and system memories, and disables an item", async () => {
        let memories = [
            {
                id: "mem_exp_1",
                category: "auth_rule",
                sourceType: "user_explicit",
                content: "仅管理员可邀请成员",
                status: "active",
                versionId: null,
                versionNumber: null,
                createdAt: "2026-12-29T00:00:00.000Z",
                updatedAt: "2026-12-29T00:00:00.000Z",
            },
            {
                id: "mem_sys_1",
                category: "architecture",
                sourceType: "model_inferred",
                content: "任务与分类使用多对一外键",
                status: "active",
                versionId: "ver_1",
                versionNumber: 1,
                createdAt: "2026-12-29T00:00:00.000Z",
                updatedAt: "2026-12-29T00:00:00.000Z",
            },
        ];
        const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
            const url = String(input);
            if (url.includes("/requirements?scope=lineage")) {
                return jsonResponse({
                    requirements: [
                        {
                            id: "req_1",
                            logicalKey: "req:kanban",
                            revision: 1,
                            title: "分类任务看板",
                            description: "支持按分类筛选任务",
                            status: "active",
                            changeReason: null,
                            createdAt: "2026-12-29T00:00:00.000Z",
                        },
                    ],
                    acceptanceCriteria: [
                        {
                            id: "ac_sys",
                            logicalKey: "sys:build",
                            revision: 1,
                            category: "build",
                            severity: "blocking",
                            description: "Build check",
                            status: "active",
                            createdAt: "2026-12-29T00:00:00.000Z",
                        },
                        {
                            id: "ac_biz",
                            logicalKey: "ac:confirm-delete",
                            revision: 1,
                            category: "functional",
                            severity: "blocking",
                            description: "删除前弹出二次确认",
                            status: "active",
                            createdAt: "2026-12-29T00:00:00.000Z",
                        },
                    ],
                });
            }
            if (url.endsWith("/memories") && (!init?.method || init.method === "GET")) {
                return jsonResponse({ memories, currentVersionId: "ver_1" });
            }
            if (url.includes("/memories/mem_sys_1") && init?.method === "PATCH") {
                memories = memories.filter((m) => m.id !== "mem_sys_1");
                return jsonResponse({ id: "mem_sys_1", status: "superseded" });
            }
            return jsonResponse({}, 404);
        });

        renderDrawer("zh-CN");
        await flushUi();

        const reqSection = document.querySelector('[data-testid="conventions-requirements"]');
        expect(reqSection?.textContent).toContain("分类任务看板");
        expect(reqSection?.textContent).toContain("删除前弹出二次确认");
        expect(reqSection?.textContent).not.toContain("Build check");

        const explicitSection = document.querySelector(
            '[data-testid="conventions-explicit-memories"]',
        );
        expect(explicitSection?.textContent).toContain("仅管理员可邀请成员");
        expect(explicitSection?.textContent).toContain("初始基线");

        const systemSection = document.querySelector('[data-testid="conventions-system-memories"]');
        expect(systemSection?.textContent).toContain("任务与分类使用多对一外键");
        expect(systemSection?.textContent).toContain("V1");

        const disableBtn = document.querySelector(
            '[data-testid="disable-memory-mem_sys_1"]',
        ) as HTMLButtonElement;
        expect(disableBtn).toBeTruthy();
        act(() => disableBtn.click());
        await flushUi();

        expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining("/api/v1/projects/prj_demo/memories/mem_sys_1"),
            expect.objectContaining({ method: "PATCH" }),
        );
        expect(document.querySelector('[data-testid="memory-item-mem_sys_1"]')).toBeNull();
        expect(document.querySelector('[data-testid="memory-item-mem_exp_1"]')).toBeTruthy();
    });

    it("renders empty state in English locale and recovers from load errors via retry", async () => {
        let shouldFail = true;
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
            const url = String(input);
            if (shouldFail) {
                return new Response(
                    JSON.stringify({
                        error: { code: "INTERNAL_ERROR", message: "boom", retryable: true },
                    }),
                    { status: 500, headers: { "content-type": "application/json" } },
                );
            }
            if (url.includes("/requirements?scope=lineage")) {
                return jsonResponse({ requirements: [], acceptanceCriteria: [] });
            }
            return jsonResponse({ memories: [], currentVersionId: null });
        });

        renderDrawer("en-US");
        await flushUi();

        const errorBox = document.querySelector('[data-testid="conventions-error"]');
        expect(errorBox?.textContent).toContain("Failed to load project conventions");

        shouldFail = false;
        const retryBtn = errorBox?.querySelector("button") as HTMLButtonElement;
        act(() => retryBtn.click());
        await flushUi();

        const emptyBox = document.querySelector('[data-testid="conventions-empty"]');
        expect(emptyBox?.textContent).toContain("key requirements and project conventions");
    });

    it("preserves disable error alert when concurrent disable of another memory succeeds", async () => {
        const memories = [
            {
                id: "mem_fail",
                category: "constraint",
                sourceType: "user_explicit",
                content: "Keep dark header",
                status: "active",
                versionId: null,
                versionNumber: null,
                createdAt: "2026-12-29T00:00:00.000Z",
                updatedAt: "2026-12-29T00:00:00.000Z",
            },
            {
                id: "mem_ok",
                category: "decision",
                sourceType: "model_inferred",
                content: "Use grid cards",
                status: "active",
                versionId: "ver_1",
                versionNumber: 1,
                createdAt: "2026-12-29T00:00:00.000Z",
                updatedAt: "2026-12-29T00:00:00.000Z",
            },
        ];
        vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
            const url = String(input);
            if (url.includes("/requirements")) {
                return jsonResponse({ requirements: [], acceptanceCriteria: [] });
            }
            if (url.endsWith("/memories") && (!init?.method || init.method === "GET")) {
                return jsonResponse({ memories, currentVersionId: "ver_1" });
            }
            if (url.includes("/memories/mem_fail") && init?.method === "PATCH") {
                return new Response(
                    JSON.stringify({
                        error: { code: "INTERNAL_ERROR", message: "fail", retryable: true },
                    }),
                    { status: 500, headers: { "content-type": "application/json" } },
                );
            }
            if (url.includes("/memories/mem_ok") && init?.method === "PATCH") {
                return jsonResponse({ id: "mem_ok", status: "superseded" });
            }
            return jsonResponse({}, 404);
        });

        renderDrawer("en-US");
        await flushUi();

        const failBtn = document.querySelector(
            '[data-testid="disable-memory-mem_fail"]',
        ) as HTMLButtonElement;
        const okBtn = document.querySelector(
            '[data-testid="disable-memory-mem_ok"]',
        ) as HTMLButtonElement;
        act(() => {
            failBtn.click();
            okBtn.click();
        });
        await flushUi();

        const errorAlert = document.querySelector('[data-testid="conventions-disable-error"]');
        expect(errorAlert?.textContent).toContain("Failed to disable convention");
    });
});
