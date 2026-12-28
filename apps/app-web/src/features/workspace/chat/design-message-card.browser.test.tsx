import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { I18nProvider } from "../../../i18n/i18n-context.js";
import type { DisplayMessage } from "./chat-data.js";
import type { ChatMutation } from "./chat-mutations.js";
import { ChatOperation } from "./chat-operation.js";
import { MessageList } from "./message-list.js";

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
});

function renderNode(node: React.ReactNode, locale: "en-US" | "zh-CN" = "zh-CN") {
    container = document.createElement("div");
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    act(() =>
        activeRoot?.render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider initialLocale={locale}>{node}</I18nProvider>
            </QueryClientProvider>,
        ),
    );
    return container;
}

function makeDesignMessage(id: string, revision: number): DisplayMessage {
    return {
        id,
        sequence: revision,
        role: "assistant",
        type: "design_card",
        status: "completed",
        content: `设计方案 V${revision}`,
        metadata: {
            designArtifactId: `art_design_${revision}`,
            revision,
            assetId: `asset_design_${revision}`,
            baseVersionId: null,
            summary: `设计方案 V${revision}`,
            designTokensPreview: { primary: revision === 1 ? "#2563EB" : "#0F766E" },
            promptDigest: `digest_${revision}`,
        },
        createdAt: `2026-12-28T12:0${revision}:00.000Z`,
        operationId: `op_${revision}`,
        assets: [],
        streaming: false,
    };
}

describe("DesignMessageCard (Browser Mode)", () => {
    it("renders design preview image, supports switching revisions V1/V2, and triggers implement/redesign actions", () => {
        const onImplementDesign = vi.fn();
        const onRedesign = vi.fn();
        const messages = [makeDesignMessage("m1", 1), makeDesignMessage("m2", 2)];

        const root = renderNode(
            <MessageList
                messages={messages}
                hasEarlier={false}
                loadingEarlier={false}
                loadEarlier={async () => {}}
                actions={{ onImplementDesign, onRedesign }}
            />,
            "zh-CN",
        );

        const cards = root.querySelectorAll('[data-testid="design-message-card"]');
        expect(cards).toHaveLength(2);
        expect(cards[0]?.getAttribute("data-superseded")).toBe("true");
        expect(cards[1]?.getAttribute("data-superseded")).toBeNull();

        const latestCard = cards[1]!;
        const img = latestCard.querySelector("img");
        expect(img?.getAttribute("src")).toBe("/api/v1/assets/asset_design_2/content");

        // Switch from V2 back to V1 inside the latest card's revision switcher
        const v1Tab = Array.from(latestCard.querySelectorAll('[role="tab"]')).find(
            (el) => el.textContent === "V1",
        ) as HTMLButtonElement | undefined;
        expect(v1Tab).toBeTruthy();
        act(() => v1Tab!.click());
        expect(latestCard.getAttribute("data-artifact-id")).toBe("art_design_1");
        expect(latestCard.querySelector("img")?.getAttribute("src")).toBe(
            "/api/v1/assets/asset_design_1/content",
        );

        // Trigger implement on selected V1
        const implementBtn = latestCard.querySelector(
            '[data-testid="design-implement-btn"]',
        ) as HTMLButtonElement;
        act(() => implementBtn.click());
        expect(onImplementDesign).toHaveBeenCalledWith("art_design_1");

        // Expand redesign form and submit feedback
        const redesignBtn = latestCard.querySelector(
            '[data-testid="design-redesign-btn"]',
        ) as HTMLButtonElement;
        act(() => redesignBtn.click());
        const textarea = latestCard.querySelector(
            '[data-testid="design-redesign-input"]',
        ) as HTMLTextAreaElement;
        expect(textarea).toBeTruthy();
        const setter = Object.getOwnPropertyDescriptor(
            window.HTMLTextAreaElement.prototype,
            "value",
        )?.set;
        act(() => {
            setter?.call(textarea, "换成更轻盈的浅色卡片布局");
            textarea.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const submitBtn = latestCard.querySelector(
            '[data-testid="design-redesign-submit"]',
        ) as HTMLButtonElement;
        act(() => submitBtn.click());
        expect(onRedesign).toHaveBeenCalledWith("art_design_1", "换成更轻盈的浅色卡片布局");
    });

    it("renders localized en-US labels and supports lightbox preview", () => {
        const root = renderNode(
            <MessageList
                messages={[makeDesignMessage("m1", 1)]}
                hasEarlier={false}
                loadingEarlier={false}
                loadEarlier={async () => {}}
                actions={{ onImplementDesign: vi.fn(), onRedesign: vi.fn() }}
            />,
            "en-US",
        );
        expect(root.textContent).toContain("Design Preview");
        expect(root.textContent).toContain("Looks good, implement this");
        expect(root.textContent).toContain("Not good enough, redesign");

        const img = root.querySelector("img") as HTMLImageElement;
        act(() => img.click());
        expect(root.querySelector('[role="dialog"]')).toBeTruthy();
    });

    it("preserves redesign feedback input when submission fails and suppresses fake delivery card on succeeded design preview", async () => {
        const onRedesign = vi.fn().mockResolvedValue(false);
        const root = renderNode(
            <div>
                <MessageList
                    messages={[makeDesignMessage("m1", 1)]}
                    hasEarlier={false}
                    loadingEarlier={false}
                    loadEarlier={async () => {}}
                    actions={{ onImplementDesign: vi.fn(), onRedesign }}
                />
                <ChatOperation
                    projectId="proj_1"
                    operation={{
                        id: "op_1",
                        kind: "build",
                        status: "succeeded",
                        phase: null,
                        inputRevision: 1,
                        errorCode: null,
                        startedAt: "2026-12-28T12:00:00.000Z",
                        finishedAt: "2026-12-28T12:00:05.000Z",
                        createdAt: "2026-12-28T12:00:00.000Z",
                        conversationId: "conv_1",
                        baseVersionId: null,
                        expectedCurrentVersionId: null,
                        detailPurged: false,
                        retryOfOperationId: null,
                        interactions: [],
                        pendingInteractionIds: [],
                        latestCandidateId: null,
                        latestCandidateTreeAvailable: false,
                        eventCursor: null,
                    }}
                    mutation={
                        { submit: vi.fn(), busy: false, error: null } as unknown as ChatMutation
                    }
                    hasDesignCardMessage
                    onOperationCreated={vi.fn()}
                />
            </div>,
            "zh-CN",
        );

        // No fake "交付成功" or "已完成交付" rendered for succeeded design preview operation
        expect(root.textContent).not.toContain("交付成功");
        expect(root.textContent).not.toContain("已完成交付");

        // Failed redesign keeps feedback textarea open with user text intact
        const redesignBtn = root.querySelector(
            '[data-testid="design-redesign-btn"]',
        ) as HTMLButtonElement;
        act(() => redesignBtn.click());
        const textarea = root.querySelector(
            '[data-testid="design-redesign-input"]',
        ) as HTMLTextAreaElement;
        const setter = Object.getOwnPropertyDescriptor(
            window.HTMLTextAreaElement.prototype,
            "value",
        )?.set;
        act(() => {
            setter?.call(textarea, "保留我的修改意见");
            textarea.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const submitBtn = root.querySelector(
            '[data-testid="design-redesign-submit"]',
        ) as HTMLButtonElement;
        await act(async () => {
            submitBtn.click();
        });
        expect(onRedesign).toHaveBeenCalledWith("art_design_1", "保留我的修改意见");
        const stillOpen = root.querySelector(
            '[data-testid="design-redesign-input"]',
        ) as HTMLTextAreaElement | null;
        expect(stillOpen?.value).toBe("保留我的修改意见");
    });
});
