import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { demoSessionResponseSchema } from "@app-builder/contracts";
import { Button } from "../../components/ui/button.js";
import { useI18n } from "../../i18n/i18n-context.js";
import { apiRequest } from "../../lib/api-client.js";
import { errorCode } from "../../lib/error-messages.js";

function previewUrl(value: string | null | undefined): string | null {
    if (!value) return null;
    const url = new URL(value);
    if (
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        url.origin === window.location.origin ||
        url.username ||
        url.password
    ) {
        return null;
    }
    return url.href;
}

function useVisitorDemo(shareToken: string, version: string) {
    const client = useQueryClient();
    const path = `/api/v1/public/shares/${encodeURIComponent(shareToken)}/demo-session`;
    const key = ["visitor-demo", shareToken, version];
    const initial = useQuery({
        queryKey: key,
        queryFn: async ({ signal }) =>
            (
                await apiRequest(path, {
                    method: "POST",
                    body: { reenter: false },
                    schema: demoSessionResponseSchema,
                    signal,
                })
            ).data,
        retry: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        gcTime: 0,
    });
    const adjust = useMutation({
        mutationFn: async (reenter: boolean) =>
            (
                await apiRequest(reenter ? path : `${path}/logout`, {
                    method: "POST",
                    body: reenter ? { reenter: true } : {},
                    schema: demoSessionResponseSchema,
                })
            ).data,
        onSuccess: (data) => client.setQueryData(key, data),
    });
    return { initial, adjust };
}

export function VisitorDemo({
    shareToken,
    version,
    title,
}: {
    shareToken: string;
    version: string;
    title: string;
}) {
    const { t } = useI18n();
    const { initial, adjust } = useVisitorDemo(shareToken, version);
    const code = errorCode(adjust.error ?? initial.error);
    const left = initial.data?.autoLoginSuppressed;
    const url =
        left || adjust.isPending || initial.isError ? null : previewUrl(initial.data?.previewUrl);
    if (code === "SHARE_REVOKED_OR_EXPIRED") {
        return <p role="alert">{t.sharing.expiredNotice}</p>;
    }
    if (initial.isPending || adjust.isPending) {
        return <p role="status">{t.common.loading}</p>;
    }
    return (
        <section className="flex min-h-0 flex-1 flex-col gap-3">
            {initial.data?.reset ? <p role="status">{t.sharing.demoResetNotice}</p> : null}
            {adjust.isError || initial.isError ? (
                <p role="alert">{t.errors[code ?? "INTERNAL_ERROR"]}</p>
            ) : null}
            {url ? (
                <DemoFrame title={title} url={url} onLogout={() => adjust.mutate(false)} />
            ) : (
                <div className="space-y-3">
                    <p>{left ? t.sharing.loggedOutNotice : t.sharing.demoUnavailable}</p>
                    <Button variant="secondary" onClick={() => adjust.mutate(true)}>
                        {left ? t.sharing.reenterButton : t.common.retry}
                    </Button>
                </div>
            )}
        </section>
    );
}

function DemoFrame({ title, url, onLogout }: { title: string; url: string; onLogout: () => void }) {
    const { t } = useI18n();
    return (
        <>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm">{t.sharing.demoNotice}</p>
                <Button variant="secondary" onClick={onLogout}>
                    {t.sharing.logoutButton}
                </Button>
            </div>
            <iframe
                title={title}
                src={url}
                sandbox="allow-scripts allow-forms allow-same-origin"
                referrerPolicy="no-referrer"
                className="min-h-[24rem] flex-1 rounded-lg border"
            />
        </>
    );
}
