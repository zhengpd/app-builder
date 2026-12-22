import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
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
});
