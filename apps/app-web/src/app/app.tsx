import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, MemoryRouter } from "react-router-dom";
import type { SupportedLocale } from "@app-builder/contracts";
import { I18nProvider } from "../i18n/i18n-context.js";
import { ToastProvider } from "../components/ui/toast.js";
import { SessionProvider } from "../features/session/session-context.js";
import type { WorkspaceState } from "../features/workspace/types/workspace-model.js";
import { AppRoutes } from "./router.js";

function createAppQueryClient(): QueryClient {
    return new QueryClient({
        defaultOptions: {
            queries: {
                retry: 1,
                refetchOnWindowFocus: false,
            },
        },
    });
}

export interface AppProps {
    initialPath?: string;
    initialLocale?: SupportedLocale;
    /** Test-only fixture injected into the workspace route. */
    workspaceFixture?: WorkspaceState;
}

export function App({ initialPath, initialLocale, workspaceFixture }: AppProps) {
    const [queryClient] = useState(createAppQueryClient);

    const router = initialPath ? (
        <MemoryRouter initialEntries={[initialPath]}>
            <AppRoutes workspaceFixture={workspaceFixture} />
        </MemoryRouter>
    ) : (
        <BrowserRouter>
            <AppRoutes workspaceFixture={workspaceFixture} />
        </BrowserRouter>
    );

    return (
        <QueryClientProvider client={queryClient}>
            <I18nProvider initialLocale={initialLocale}>
                <SessionProvider>
                    <ToastProvider>{router}</ToastProvider>
                </SessionProvider>
            </I18nProvider>
        </QueryClientProvider>
    );
}
