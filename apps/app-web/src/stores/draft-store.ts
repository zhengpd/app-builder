import { useSyncExternalStore } from "react";
import type { InstructionDeliveryMode } from "@app-builder/contracts";

export interface DraftAttachmentMeta {
    assetId: string;
    filename: string;
    usageKind: "style_reference" | "web_asset" | "issue_screenshot";
}

export interface ProjectDraft {
    text: string;
    deliveryMode: InstructionDeliveryMode;
    attachments: DraftAttachmentMeta[];
}

const EMPTY_DRAFT: ProjectDraft = { text: "", deliveryMode: "steer", attachments: [] };
const listeners = new Map<string, Set<() => void>>();
const cache = new Map<string, ProjectDraft>();

function storageKey(projectId: string): string {
    return `app-builder.draft.${projectId}`;
}

function readDraft(projectId: string): ProjectDraft {
    try {
        const raw = window.localStorage.getItem(storageKey(projectId));
        if (!raw) {
            return EMPTY_DRAFT;
        }
        const parsed = JSON.parse(raw) as Partial<ProjectDraft>;
        return {
            text: typeof parsed.text === "string" ? parsed.text : "",
            deliveryMode:
                parsed.deliveryMode === "append_at_safe_point" ? "append_at_safe_point" : "steer",
            attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
        };
    } catch {
        return EMPTY_DRAFT;
    }
}

export function loadDraft(projectId: string): ProjectDraft {
    const cached = cache.get(projectId);
    if (cached) {
        return cached;
    }
    const draft = readDraft(projectId);
    cache.set(projectId, draft);
    return draft;
}

export function saveDraft(projectId: string, patch: Partial<ProjectDraft>): ProjectDraft {
    const next = { ...loadDraft(projectId), ...patch };
    cache.set(projectId, next);
    try {
        window.localStorage.setItem(storageKey(projectId), JSON.stringify(next));
    } catch {
        // Ignore storage errors in restricted contexts.
    }
    listeners.get(projectId)?.forEach((fn) => fn());
    return next;
}

export function clearDraft(projectId: string): void {
    cache.set(projectId, EMPTY_DRAFT);
    try {
        window.localStorage.removeItem(storageKey(projectId));
    } catch {
        // Ignore storage errors in restricted contexts.
    }
    listeners.get(projectId)?.forEach((fn) => fn());
}

function subscribe(projectId: string, listener: () => void): () => void {
    const set = listeners.get(projectId) ?? new Set();
    set.add(listener);
    listeners.set(projectId, set);
    return () => {
        set.delete(listener);
    };
}

/** React binding: draft isolated per projectId, survives locale switches. */
export function useDraft(projectId: string): {
    draft: ProjectDraft;
    update: (patch: Partial<ProjectDraft>) => void;
    clear: () => void;
} {
    const draft = useSyncExternalStore(
        (listener) => subscribe(projectId, listener),
        () => loadDraft(projectId),
        () => EMPTY_DRAFT,
    );
    return {
        draft,
        update: (patch) => saveDraft(projectId, patch),
        clear: () => clearDraft(projectId),
    };
}
