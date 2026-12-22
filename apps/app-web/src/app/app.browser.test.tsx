import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDemoWorkspaceState } from "../testing/workspace-fixtures.js";
import { App } from "./app.js";

let activeRoot: Root | null = null;
let container: HTMLDivElement | null = null;

beforeAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
    if (activeRoot) {
        act(() => {
            activeRoot?.unmount();
        });
        activeRoot = null;
    }
    container?.remove();
    container = null;
});

function setNativeTextareaValue(textarea: HTMLTextAreaElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value",
    )?.set;
    setter?.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("app-web HomePage (Browser Mode)", () => {
    it("switches locale between zh-CN and en-US without losing prompt draft", () => {
        container = document.createElement("div");
        document.body.appendChild(container);
        activeRoot = createRoot(container);

        act(() => {
            activeRoot?.render(<App initialPath="/" initialLocale="zh-CN" />);
        });

        const heading = container.querySelector('[data-testid="hero-title"]');
        const textarea = container.querySelector<HTMLTextAreaElement>(
            '[data-testid="prompt-input"]',
        );
        const toggleButton = container.querySelector<HTMLButtonElement>(
            '[data-testid="locale-toggle"]',
        );

        expect(heading?.textContent).toBe("描述你想构建的应用");
        expect(textarea).not.toBeNull();
        expect(toggleButton).not.toBeNull();

        act(() => {
            setNativeTextareaValue(textarea!, "Build a personal CRM app");
        });
        expect(textarea!.value).toBe("Build a personal CRM app");

        act(() => {
            toggleButton!.click();
        });

        expect(heading?.textContent).toBe("Describe the app you want to build");
        expect(textarea!.value).toBe("Build a personal CRM app");
    });

    it("renders /projects/proj_demo workspace controls and toggles locale without losing composer draft", () => {
        window.localStorage.removeItem("app-builder.draft.proj_demo");
        container = document.createElement("div");
        document.body.appendChild(container);
        activeRoot = createRoot(container);

        act(() => {
            activeRoot?.render(
                <App
                    initialPath="/projects/proj_demo"
                    initialLocale="zh-CN"
                    workspaceFixture={createDemoWorkspaceState("proj_demo")}
                />,
            );
        });

        const phaseProgress = container.querySelector('[data-testid="phase-progress"]');
        const hitlCard = container.querySelector('[data-testid="hitl-card"]');
        const interruptBtn = container.querySelector<HTMLButtonElement>(
            '[data-testid="interrupt-btn"]',
        );
        const stopBtn = container.querySelector<HTMLButtonElement>('[data-testid="stop-btn"]');
        const steerBtn = container.querySelector<HTMLButtonElement>('[data-testid="mode-steer"]');
        const appendBtn = container.querySelector<HTMLButtonElement>('[data-testid="mode-append"]');
        const composer = container.querySelector<HTMLTextAreaElement>(
            '[data-testid="workspace-composer"]',
        );
        const toggleButton = container.querySelector<HTMLButtonElement>(
            '[data-testid="locale-toggle"]',
        );

        expect(phaseProgress).not.toBeNull();
        expect(hitlCard).not.toBeNull();
        expect(interruptBtn?.textContent).toContain("打断");
        expect(stopBtn?.textContent).toContain("停止");
        expect(steerBtn?.textContent).toBe("立即转向");
        expect(appendBtn?.textContent).toBe("安全点追加");
        expect(steerBtn?.getAttribute("aria-pressed")).toBe("true");

        act(() => {
            appendBtn!.click();
            setNativeTextareaValue(composer!, "Add CSV export for filtered contacts");
        });

        expect(appendBtn?.getAttribute("aria-pressed")).toBe("true");
        expect(composer!.value).toBe("Add CSV export for filtered contacts");

        act(() => {
            toggleButton!.click();
        });

        expect(interruptBtn?.textContent).toContain("Interrupt");
        expect(stopBtn?.textContent).toContain("Stop");
        expect(steerBtn?.textContent).toBe("Steer Now");
        expect(appendBtn?.textContent).toBe("Queue at Safe Point");
        expect(composer!.value).toBe("Add CSV export for filtered contacts");
    });
});
