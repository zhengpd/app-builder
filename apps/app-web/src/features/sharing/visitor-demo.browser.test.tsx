import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vite-plus/test";
import { I18nProvider } from "../../i18n/i18n-context.js";
import { VisitorDemo } from "./visitor-demo.js";

const path = "/api/v1/public/shares/share_test/demo-session";
const preview = "https://preview.invalid/demo";

function testSession() {
    const hits: Array<{ path: string; reenter?: boolean }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { reenter?: boolean };
        hits.push({ path: url, reenter: body.reenter });
        const data = url.endsWith("/logout")
            ? { autoLoginSuppressed: true }
            : { autoLoginSuppressed: false, previewUrl: body.reenter ? preview : null };
        return new Response(JSON.stringify({ data }), { status: 200 });
    });
    return hits;
}

async function clickButton(container: HTMLElement, label: string) {
    const button = Array.from(container.querySelectorAll("button")).find(
        (item) => item.textContent === label,
    );
    expect(button).toBeDefined();
    await act(async () => button?.click());
}

it("uses the server preview URL and removes the frame after confirmed logout", async () => {
    const hits = testSession();
    const client = new QueryClient();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
        await act(async () =>
            root.render(
                <QueryClientProvider client={client}>
                    <I18nProvider initialLocale="en-US">
                        <VisitorDemo shareToken="share_test" version="ver_test" title="Demo" />
                    </I18nProvider>
                </QueryClientProvider>,
            ),
        );
        await expect
            .poll(() => container.textContent)
            .toContain("This shared app has no available demo preview.");
        expect(container.querySelector("iframe")).toBeNull();
        await clickButton(container, "Retry");
        await expect
            .poll(() => container.querySelector("iframe")?.getAttribute("src"))
            .toBe(preview);
        await clickButton(container, "Log Out Demo");
        await expect.poll(() => container.textContent).toContain("You have logged out");
        expect(container.querySelector("iframe")).toBeNull();
        expect(hits).toEqual([
            { path, reenter: false },
            { path, reenter: true },
            { path: `${path}/logout`, reenter: undefined },
        ]);
    } finally {
        await act(async () => root.unmount());
        client.clear();
        container.remove();
        vi.unstubAllGlobals();
    }
});
