import type { SupportedLocale } from "@app-builder/contracts";
import zhCommon from "./locales/zh-CN/common.json";
import zhHome from "./locales/zh-CN/home.json";
import zhWorkspace from "./locales/zh-CN/workspace.json";
import zhPreview from "./locales/zh-CN/preview.json";
import zhVersions from "./locales/zh-CN/versions.json";
import zhSharing from "./locales/zh-CN/sharing.json";
import zhRecovery from "./locales/zh-CN/recovery.json";
import zhErrors from "./locales/zh-CN/errors.json";
import enCommon from "./locales/en-US/common.json";
import enHome from "./locales/en-US/home.json";
import enWorkspace from "./locales/en-US/workspace.json";
import enPreview from "./locales/en-US/preview.json";
import enVersions from "./locales/en-US/versions.json";
import enSharing from "./locales/en-US/sharing.json";
import enRecovery from "./locales/en-US/recovery.json";
import enErrors from "./locales/en-US/errors.json";

export const zhCN = {
    common: zhCommon,
    home: zhHome,
    workspace: zhWorkspace,
    preview: zhPreview,
    versions: zhVersions,
    sharing: zhSharing,
    recovery: zhRecovery,
    errors: zhErrors,
} as const;

export type TranslationBundle = {
    [N in keyof typeof zhCN]: { [K in keyof (typeof zhCN)[N]]: string };
};

export const enUS: TranslationBundle = {
    common: enCommon,
    home: enHome,
    workspace: enWorkspace,
    preview: enPreview,
    versions: enVersions,
    sharing: enSharing,
    recovery: enRecovery,
    errors: enErrors,
};

export const bundles: Record<SupportedLocale, TranslationBundle> = {
    "zh-CN": zhCN,
    "en-US": enUS,
};

export const LOCALE_STORAGE_KEY = "app-builder.locale";

export function resolveInitialLocale(): SupportedLocale {
    if (typeof window === "undefined") {
        return "zh-CN";
    }
    try {
        const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
        if (stored === "zh-CN" || stored === "en-US") {
            return stored;
        }
    } catch {
        // Ignore storage errors in restricted browser contexts.
    }
    const navLang = window.navigator.language.toLowerCase();
    return navLang.startsWith("en") ? "en-US" : "zh-CN";
}
