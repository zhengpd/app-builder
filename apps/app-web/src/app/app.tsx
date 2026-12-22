import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, MemoryRouter } from "react-router-dom";
import type { SupportedLocale } from "@app-builder/contracts";
import { I18nProvider } from "../i18n/i18n-context.js";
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
}

export function App({ initialPath, initialLocale }: AppProps) {
    const [queryClient] = useState(createAppQueryClient);

    const router = initialPath ? (
        <MemoryRouter initialEntries={[initialPath]}>
            <AppRoutes />
        </MemoryRouter>
    ) : (
        <BrowserRouter>
            <AppRoutes />
        </BrowserRouter>
    );

    return (
        <QueryClientProvider client={queryClient}>
            <I18nProvider initialLocale={initialLocale}>{router}</I18nProvider>
        </QueryClientProvider>
    );
}
