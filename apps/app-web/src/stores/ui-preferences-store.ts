import { useSyncExternalStore } from "react";

export type PreviewViewport = "full" | "tablet" | "mobile";

export interface UiPreferences {
    leftPaneWidth: number;
    previewViewport: PreviewViewport;
    stepsExpanded: boolean;
}

const STORAGE_KEY = "app-builder.ui-preferences";
const DEFAULTS: UiPreferences = {
    leftPaneWidth: 400,
    previewViewport: "full",
    stepsExpanded: false,
};

let cached: UiPreferences | null = null;
const listeners = new Set<() => void>();

function read(): UiPreferences {
    try {
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (!raw) {
            return DEFAULTS;
        }
        const parsed = JSON.parse(raw) as Partial<UiPreferences>;
        const width =
            typeof parsed.leftPaneWidth === "number"
                ? Math.min(560, Math.max(320, parsed.leftPaneWidth))
                : DEFAULTS.leftPaneWidth;
        return {
            leftPaneWidth: width,
            previewViewport:
                parsed.previewViewport === "tablet" || parsed.previewViewport === "mobile"
                    ? parsed.previewViewport
                    : "full",
            stepsExpanded: parsed.stepsExpanded === true,
        };
    } catch {
        return DEFAULTS;
    }
}

export function loadUiPreferences(): UiPreferences {
    cached ??= read();
    return cached;
}

export function saveUiPreferences(patch: Partial<UiPreferences>): UiPreferences {
    const next = { ...loadUiPreferences(), ...patch };
    next.leftPaneWidth = Math.min(560, Math.max(320, next.leftPaneWidth));
    cached = next;
    try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
        // Ignore storage errors in restricted contexts.
    }
    listeners.forEach((fn) => fn());
    return next;
}

export function useUiPreferences(): {
    prefs: UiPreferences;
    update: (patch: Partial<UiPreferences>) => void;
} {
    const prefs = useSyncExternalStore(
        (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        loadUiPreferences,
        () => DEFAULTS,
    );
    return { prefs, update: saveUiPreferences };
}
