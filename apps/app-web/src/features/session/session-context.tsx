import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from "react";
import type { SupportedLocale } from "@app-builder/contracts";
import { apiRequest } from "../../lib/api-client.js";
import { useI18n } from "../../i18n/i18n-context.js";

export interface SessionDto {
    user: { id: string; kind: string; locale: SupportedLocale };
    workspace: { id: string; name: string; hasRecoveryCode: boolean };
}

function parseSessionDto(input: unknown): SessionDto {
    const raw = (input ?? {}) as Record<string, unknown>;
    const user = (raw.user ?? {}) as Record<string, unknown>;
    const workspace = (raw.workspace ?? {}) as Record<string, unknown>;
    const locale = user.locale;
    if (
        typeof user.id !== "string" ||
        typeof user.kind !== "string" ||
        (locale !== "zh-CN" && locale !== "en-US") ||
        typeof workspace.id !== "string" ||
        typeof workspace.name !== "string" ||
        typeof workspace.hasRecoveryCode !== "boolean"
    ) {
        throw new Error("Invalid session response");
    }
    return {
        user: { id: user.id, kind: user.kind, locale },
        workspace: {
            id: workspace.id,
            name: workspace.name,
            hasRecoveryCode: workspace.hasRecoveryCode,
        },
    };
}

const sessionResponseSchema = { parse: parseSessionDto };
export type SessionStatus = "loading" | "ready" | "anonymous";

export interface SessionContextValue {
    status: SessionStatus;
    session: SessionDto | null;
    error: unknown;
    refresh: () => Promise<void>;
    setLocale: (next: SupportedLocale) => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
    const { locale, setLocale: setI18nLocale } = useI18n();
    const [status, setStatus] = useState<SessionStatus>("loading");
    const [session, setSession] = useState<SessionDto | null>(null);
    const [error, setError] = useState<unknown>(null);
    const adoptedServerLocale = useRef(false);
    const localeRef = useRef(locale);
    localeRef.current = locale;

    const refresh = useCallback(async () => {
        try {
            const { data } = await apiRequest("/api/v1/session/bootstrap", {
                method: "POST",
                body: {},
                schema: sessionResponseSchema,
            });
            setSession(data);
            setError(null);
            setStatus("ready");
            if (!adoptedServerLocale.current) {
                adoptedServerLocale.current = true;
                if (data.user.locale !== localeRef.current) setI18nLocale(data.user.locale);
            }
        } catch (cause) {
            setError(cause);
            setStatus("anonymous");
        }
    }, [setI18nLocale]);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const setLocale = useCallback(
        async (next: SupportedLocale) => {
            setI18nLocale(next);
            try {
                await apiRequest("/api/v1/session/preferences", {
                    method: "PATCH",
                    body: { locale: next },
                });
            } catch {
                // Preference sync is best-effort; local locale already applied.
            }
        },
        [setI18nLocale],
    );

    const value = useMemo<SessionContextValue>(
        () => ({ status, session, error, refresh, setLocale }),
        [status, session, error, refresh, setLocale],
    );

    return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
    const ctx = useContext(SessionContext);
    if (!ctx) {
        throw new Error("useSession must be used inside SessionProvider");
    }
    return ctx;
}
