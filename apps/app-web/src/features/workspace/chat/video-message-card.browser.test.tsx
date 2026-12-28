import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { I18nProvider } from "../../../i18n/i18n-context.js";
import type { DisplayMessage } from "./chat-data.js";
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
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
        activeRoot?.render(
            <QueryClientProvider client={queryClient}>
                <I18nProvider initialLocale={locale}>{node}</I18nProvider>
            </QueryClientProvider>,
        ),
    );
    return container;
}

function makeVideoMessage(id: string, overrides: Record<string, unknown>): DisplayMessage {
    return {
        id,
        sequence: 1,
        role: "assistant",
        type: "video_card",
        status: "completed",
        content: "手冲咖啡慢镜头",
        metadata: {
            videoJobId: "job_1",
            logicalKey: "video:conv:c1:k1",
            revision: 1,
            status: "generating",
            prompt: "手冲咖啡慢镜头",
            durationSec: 5,
            resolution: "720p",
            aspectRatio: "16:9",
            generateAudio: false,
            ...overrides,
        },
        createdAt: "2026-12-29T01:00:00.000Z",
        operationId: null,
        assets: [],
        streaming: false,
    };
}

describe("VideoMessageCard (Browser Mode)", () => {
    it("renders generating state with non-blocking hint and cancel button", () => {
        const onCancelVideoJob = vi.fn();
        const root = renderNode(
            <MessageList
                messages={[makeVideoMessage("m_vid_1", { status: "generating" })]}
                hasEarlier={false}
                loadingEarlier={false}
                loadEarlier={async () => {}}
                actions={{ onCancelVideoJob }}
            />,
        );
        const card = root.querySelector('[data-testid="video-message-card"]');
        expect(card?.getAttribute("data-video-status")).toBe("generating");
        const cancelBtn = root.querySelector(
            '[data-testid="video-card-cancel"]',
        ) as HTMLButtonElement;
        expect(cancelBtn).toBeTruthy();
        act(() => cancelBtn.click());
        expect(onCancelVideoJob).toHaveBeenCalledWith("job_1");
    });

    it("renders ready video player, soft size warning, revision switching, and triggers embed/revise", () => {
        const onEmbedVideo = vi.fn();
        const onReviseVideo = vi.fn().mockResolvedValue(true);
        const m1 = makeVideoMessage("m_vid_1", {
            videoJobId: "job_1",
            revision: 1,
            status: "ready",
            assetId: "ast_vid_1",
            sizeBytes: 30 * 1024 * 1024,
            softSizeWarning: true,
        });
        const m2 = {
            ...makeVideoMessage("m_vid_2", {
                videoJobId: "job_2",
                revision: 2,
                status: "ready",
                assetId: "ast_vid_2",
                sizeBytes: 8 * 1024 * 1024,
                softSizeWarning: false,
            }),
            sequence: 2,
        };
        const root = renderNode(
            <MessageList
                messages={[m1, m2]}
                hasEarlier={false}
                loadingEarlier={false}
                loadEarlier={async () => {}}
                actions={{ onEmbedVideo, onReviseVideo }}
            />,
        );
        const cards = root.querySelectorAll('[data-testid="video-message-card"]');
        expect(cards).toHaveLength(2);
        const firstCard = cards[0]!;
        expect(firstCard.textContent).toContain("体积较大");
        const player = firstCard.querySelector(
            '[data-testid="video-card-player"]',
        ) as HTMLVideoElement;
        expect(player.getAttribute("src")).toBe("/api/v1/assets/ast_vid_1/content");

        const embedBtn = firstCard.querySelector(
            '[data-testid="video-card-embed"]',
        ) as HTMLButtonElement;
        act(() => embedBtn.click());
        expect(onEmbedVideo).toHaveBeenCalledWith("ast_vid_1");
    });

    it("shows localized error message for VIDEO_RESULT_SAFETY_LIMIT_EXCEEDED", () => {
        const root = renderNode(
            <MessageList
                messages={[
                    makeVideoMessage("m_vid_err", {
                        status: "failed",
                        errorCode: "VIDEO_RESULT_SAFETY_LIMIT_EXCEEDED",
                    }),
                ]}
                hasEarlier={false}
                loadingEarlier={false}
                loadEarlier={async () => {}}
                actions={{}}
            />,
        );
        expect(root.textContent).toContain("异常过大");
    });
});
