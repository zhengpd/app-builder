import { createHash } from "node:crypto";
import { TEMPLATE_VITE_CONFIG_SOURCE } from "./template-files.js";

// Known platform template revisions (with and without tailwindcss) before and after legacy source-export cleanup.
const legacyConfigDigests = new Set([
    "07cb09abb90da0fc77dcec451683b6e2d1f036cb0b05865d3db8aa5e00cfc3b4",
    "a62412d22f2c96721707ddc12d51d0eb46af6dfa8e2e138b911b1a2a9f650a7f",
    "c724aeda3bea355eca919e765b3b43ce5809a14a81a58e0a61bb5476e1871c2d",
    "690aeb1d868f2e0e948a65cf819a0e57d4afe48430fe11a80fa6fd40adfe92e7",
]);

export type PreviewConfigResolution = {
    readonly content: string;
    readonly status: "unchanged" | "migrated" | "unrecognized_legacy";
};

export function resolvePreviewTemplateConfig(
    relativePath: string,
    content: string,
): PreviewConfigResolution {
    if (relativePath !== "vite.config.ts" || content === TEMPLATE_VITE_CONFIG_SOURCE) {
        return { content, status: "unchanged" };
    }
    const digest = createHash("sha256").update(content).digest("hex");
    if (legacyConfigDigests.has(digest)) {
        return { content: TEMPLATE_VITE_CONFIG_SOURCE, status: "migrated" };
    }
    if (content.includes("data-ab-source") || content.includes("__ab/visual-edit-bridge.js")) {
        return { content, status: "unrecognized_legacy" };
    }
    return { content, status: "unchanged" };
}

export function updateLegacyPreviewConfig(relativePath: string, content: string): string {
    return resolvePreviewTemplateConfig(relativePath, content).content;
}
