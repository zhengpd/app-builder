import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiClientError, apiRequest } from "../../../lib/api-client.js";
import { queryKeys } from "../../../lib/query-keys.js";
import { randomUuid } from "../../../lib/uuid.js";

interface ChatRequest {
    path: string;
    method?: "POST" | "PATCH";
    body?: unknown;
    key?: string;
}

export function useChatMutation(projectId: string) {
    const client = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<unknown>(null);
    const inFlight = useRef(false);
    const outstandingKeys = useRef(new Map<string, string>());

    async function submit<T>({ path, method = "POST", body, key }: ChatRequest) {
        if (inFlight.current) return;
        inFlight.current = true;
        setBusy(true);
        setError(null);
        const fingerprint = JSON.stringify([path, method, body, key]);
        const token = key ?? outstandingKeys.current.get(fingerprint) ?? randomUuid();
        outstandingKeys.current.set(fingerprint, token);
        try {
            const result = await apiRequest<T>(path, { method, body, idempotencyKey: token });
            outstandingKeys.current.delete(fingerprint);
            return result.data;
        } catch (failure) {
            if (failure instanceof ApiClientError && failure.status < 500) {
                outstandingKeys.current.delete(fingerprint);
            }
            setError(failure);
            return undefined;
        } finally {
            inFlight.current = false;
            setBusy(false);
            void client.invalidateQueries({ queryKey: queryKeys.project(projectId) });
        }
    }

    return { submit, busy, error };
}

export type ChatMutation = ReturnType<typeof useChatMutation>;
