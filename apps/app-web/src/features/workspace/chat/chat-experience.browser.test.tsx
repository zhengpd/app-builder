import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { I18nProvider } from "../../../i18n/i18n-context.js";
import type { DisplayMessage } from "./chat-data.js";
import { ChatInteractionCard } from "./chat-interaction.js";
import type { ChatMutation } from "./chat-mutations.js";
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

function renderNode(node: React.ReactNode) {
    container = document.createElement("div");
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    act(() => activeRoot?.render(<I18nProvider initialLocale="en-US">{node}</I18nProvider>));
    return container;
}

describe("Chat structured cards & 7-kind HITL (Browser Mode)", () => {
    it("renders plan_card, delivery_result with 4 links, and error_notice", () => {
        const onRevisePlan = vi.fn();
        const onOpenQuality = vi.fn();
        const messages: DisplayMessage[] = [
            {
                id: "m1",
                sequence: 1,
                role: "assistant",
                type: "plan_card",
                status: "completed",
                content: "Plan for inventory app",
                metadata: { revision: 2, planArtifactId: "art_plan_2", bullets: ["Add CSV"] },
                createdAt: "2026-12-22T12:00:00.000Z",
                operationId: "op_1",
                assets: [],
                streaming: false,
            },
            {
                id: "m2",
                sequence: 2,
                role: "assistant",
                type: "delivery_result",
                status: "completed",
                content: "Delivered V2",
                metadata: {
                    versionNumber: 2,
                    baseVersion: "V1",
                    filesChanged: 4,
                    acceptancePassed: 5,
                    acceptanceTotal: 5,
                },
                createdAt: "2026-12-22T12:05:00.000Z",
                operationId: "op_1",
                assets: [],
                streaming: false,
            },
            {
                id: "m3",
                sequence: 3,
                role: "system",
                type: "error_notice",
                status: "completed",
                content: "Sandbox disk full",
                metadata: {},
                createdAt: "2026-12-22T12:06:00.000Z",
                operationId: "op_1",
                assets: [],
                streaming: false,
            },
        ];
        const root = renderNode(
            <MessageList
                messages={messages}
                hasEarlier={false}
                loadingEarlier={false}
                loadEarlier={async () => {}}
                actions={{
                    onRevisePlan,
                    onOpenPreview: vi.fn(),
                    onOpenChanges: vi.fn(),
                    onOpenQuality,
                    onOpenVersions: vi.fn(),
                }}
            />,
        );
        expect(root.querySelector('[data-testid="plan-message-card"]')).not.toBeNull();
        expect(root.querySelector('[data-testid="delivery-result-card"]')).not.toBeNull();
        expect(root.querySelector('[data-testid="error-notice-card"]')).not.toBeNull();

        const modifyBtn = [...root.querySelectorAll("button")].find((b) =>
            b.textContent?.includes("Modify plan"),
        );
        act(() => modifyBtn?.click());
        expect(onRevisePlan).toHaveBeenCalledWith("art_plan_2");

        const qualityBtn = [...root.querySelectorAll("button")].find((b) =>
            b.textContent?.includes("Quality Report"),
        );
        act(() => qualityBtn?.click());
        expect(onOpenQuality).toHaveBeenCalledTimes(1);
    });

    it("renders clarification options, base_version choices, and screenshot guidance", () => {
        const submit = vi.fn(async () => ({}));
        const mutation: ChatMutation = { submit, busy: false, error: null };
        const root = renderNode(
            <div>
                <ChatInteractionCard
                    projectId="proj_1"
                    mutation={mutation}
                    revise={vi.fn()}
                    interaction={{
                        id: "int_1",
                        operationId: "op_1",
                        kind: "clarification",
                        blockingScope: "operation",
                        status: "pending",
                        promptPayload: {
                            question: "Choose layout",
                            options: [{ id: "grid", label: "Grid", recommended: true }],
                        },
                        expiresAt: null,
                        resolvedAt: null,
                    }}
                />
                <ChatInteractionCard
                    projectId="proj_1"
                    mutation={mutation}
                    revise={vi.fn()}
                    interaction={{
                        id: "int_2",
                        operationId: "op_1",
                        kind: "base_version_confirmation",
                        blockingScope: "operation",
                        status: "pending",
                        promptPayload: { summary: "Version changed from V1 to V2" },
                        expiresAt: null,
                        resolvedAt: null,
                    }}
                />
                <ChatInteractionCard
                    projectId="proj_1"
                    mutation={mutation}
                    revise={vi.fn()}
                    interaction={{
                        id: "int_3",
                        operationId: "op_1",
                        kind: "screenshot_confirmation",
                        blockingScope: "operation",
                        status: "pending",
                        promptPayload: {},
                        expiresAt: null,
                        resolvedAt: null,
                    }}
                />
            </div>,
        );
        const gridBtn = [...root.querySelectorAll("button")].find((b) =>
            b.textContent?.includes("Grid"),
        );
        act(() => gridBtn?.click());
        expect(submit).toHaveBeenCalledWith(
            expect.objectContaining({
                body: { decision: "answer", payload: { answer: "Grid", optionId: "grid" } },
            }),
        );

        const latestBtn = [...root.querySelectorAll("button")].find((b) =>
            b.textContent?.includes("Use Latest Version"),
        );
        act(() => latestBtn?.click());
        expect(submit).toHaveBeenCalledWith(
            expect.objectContaining({
                body: { decision: "approve", payload: { choice: "use_latest" } },
            }),
        );
        expect(root.textContent).toContain("Capture Region");
    });
});
