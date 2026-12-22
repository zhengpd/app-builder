import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
    AttachmentTray,
    type AttachedAsset,
} from "../../components/attachments/attachment-tray.js";
import { I18nProvider } from "../../i18n/i18n-context.js";

function UploadForm() {
    const [assets, setAssets] = useState<AttachedAsset[]>([]);
    const [pending, setPending] = useState(false);
    return (
        <>
            <AttachmentTray attachments={assets} onChange={setAssets} onPendingChange={setPending}>
                <textarea />
            </AttachmentTray>
            <button type="submit" disabled={pending}>
                Submit
            </button>
        </>
    );
}

afterEach(() => vi.restoreAllMocks());

it("tracks uploads pasted into the prompt through failure and removal", async () => {
    const xhrs: XMLHttpRequest[] = [];
    vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (this: XMLHttpRequest) {
        xhrs.push(this);
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
        await act(async () =>
            root.render(
                <I18nProvider initialLocale="en-US">
                    <UploadForm />
                </I18nProvider>,
            ),
        );
        const files = new DataTransfer();
        files.items.add(new File(["sample"], "sample.png", { type: "image/png" }));
        const paste = new ClipboardEvent("paste", { bubbles: true, clipboardData: files });
        await act(async () => container.querySelector("textarea")?.dispatchEvent(paste));
        const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]');
        expect(submit?.disabled).toBe(true);
        await expect.poll(() => xhrs.length).toBe(1);
        await act(async () => xhrs[0]?.dispatchEvent(new Event("error")));
        expect(submit?.disabled).toBe(true);
        await act(async () =>
            container
                .querySelector<HTMLButtonElement>('button[aria-label="Remove attachment"]')
                ?.click(),
        );
        expect(submit?.disabled).toBe(false);
    } finally {
        await act(async () => root.unmount());
        container.remove();
    }
});
