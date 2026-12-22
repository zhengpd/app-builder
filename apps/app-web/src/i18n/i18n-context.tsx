import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { SupportedLocale } from "@app-builder/contracts";
import {
    bundles,
    LOCALE_STORAGE_KEY,
    resolveInitialLocale,
    type TranslationBundle,
} from "./index.js";

export interface I18nContextValue {
    locale: SupportedLocale;
    t: TranslationBundle;
    setLocale: (next: SupportedLocale) => void;
    toggleLocale: () => void;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export interface I18nProviderProps {
    initialLocale?: SupportedLocale;
    children: ReactNode;
}

export function I18nProvider({ initialLocale, children }: I18nProviderProps) {
    const [locale, setLocale] = useState<SupportedLocale>(
        () => initialLocale ?? resolveInitialLocale(),
    );

    useEffect(() => {
        if (typeof document !== "undefined") {
            document.documentElement.lang = locale;
        }
        try {
            window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
        } catch {
            // Ignore storage write errors in restricted contexts.
        }
    }, [locale]);

    const value = useMemo<I18nContextValue>(
        () => ({
            locale,
            t: bundles[locale],
            setLocale,
            toggleLocale: () => {
                setLocale((prev) => (prev === "zh-CN" ? "en-US" : "zh-CN"));
            },
        }),
        [locale],
    );

    return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
    const ctx = useContext(I18nContext);
    if (!ctx) {
        throw new Error("useI18n must be used inside I18nProvider");
    }
    return ctx;
}
