import { useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { publicShareInfoSchema } from "@app-builder/contracts";
import { useI18n } from "../../i18n/i18n-context.js";
import { apiRequest } from "../../lib/api-client.js";
import { errorCode } from "../../lib/error-messages.js";
import { queryKeys } from "../../lib/query-keys.js";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { VisitorDemo } from "./visitor-demo.js";
import { useSession } from "../session/session-context.js";

function usePublicShare(shareToken: string) {
    const path = `/api/v1/public/shares/${encodeURIComponent(shareToken)}`;
    const navigate = useNavigate();
    const { status } = useSession();
    const retry = useRef<{ version: string; key: string } | null>(null);
    const inFlight = useRef(false);
    const [remixing, setRemixing] = useState(false);
    const [failure, setFailure] = useState<ReturnType<typeof errorCode>>(null);
    const share = useQuery({
        queryKey: queryKeys.publicShare(shareToken),
        retry: false,
        queryFn: async ({ signal }) =>
            (await apiRequest(path, { signal, schema: publicShareInfoSchema })).data,
    });

    async function remix() {
        const version = share.data?.currentVersionId;
        if (!version || !share.data?.remixAllowed || status !== "ready" || inFlight.current) {
            return;
        }
        inFlight.current = true;
        setRemixing(true);
        setFailure(null);
        try {
            if (retry.current?.version !== version) {
                retry.current = { version, key: crypto.randomUUID() };
            }
            const { data } = await apiRequest<{ projectId: string }>(`${path}/remix`, {
                method: "POST",
                body: { expectedVersionId: version },
                idempotencyKey: retry.current.key,
            });
            navigate(`/projects/${encodeURIComponent(data.projectId)}`);
        } catch (error) {
            setFailure(errorCode(error) ?? "INTERNAL_ERROR");
        } finally {
            inFlight.current = false;
            setRemixing(false);
        }
    }
    async function refresh() {
        const result = await share.refetch();
        if (result.isSuccess) {
            setFailure(null);
        } else {
            setFailure(errorCode(result.error) ?? "INTERNAL_ERROR");
        }
    }
    return { share, remix, remixing, failure, status, refresh };
}

function ShareDetails({
    shareToken,
    state,
}: {
    shareToken: string;
    state: ReturnType<typeof usePublicShare>;
}) {
    const { t } = useI18n();
    const { share, failure } = state;
    const code = failure ?? errorCode(share.error);
    if (code === "SHARE_REVOKED_OR_EXPIRED") {
        return <p role="alert">{t.sharing.expiredNotice}</p>;
    }
    if (share.isPending) {
        return <p role="status">{t.common.loading}</p>;
    }
    if (share.isError || code === "BASE_VERSION_STALE") {
        return (
            <div role="alert" className="space-y-3">
                <p>
                    {code === "BASE_VERSION_STALE"
                        ? t.sharing.baseVersionChangedBody
                        : t.errors[code ?? "INTERNAL_ERROR"]}
                </p>
                <Button onClick={() => void state.refresh()}>
                    {code === "BASE_VERSION_STALE"
                        ? t.sharing.baseVersionRefreshButton
                        : t.common.retry}
                </Button>
            </div>
        );
    }
    return (
        <>
            {share.data ? (
                <VisitorDemo
                    key={share.data.currentVersionId}
                    shareToken={shareToken}
                    version={share.data.currentVersionId}
                    title={share.data.title}
                />
            ) : null}
            {code ? <p role="alert">{t.errors[code]}</p> : null}
        </>
    );
}

function SharePageContent({ shareToken }: { shareToken: string }) {
    const { t, locale } = useI18n();
    const { setLocale } = useSession();
    const state = usePublicShare(shareToken);
    const data = state.share.isError ? undefined : state.share.data;
    return (
        <div className="flex min-h-dvh flex-col bg-[var(--bg-canvas)]">
            <header className="flex min-h-[52px] flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-2">
                <div className="flex flex-wrap items-center gap-2">
                    <h1 className="font-semibold">{data?.title ?? t.sharing.publicTitle}</h1>
                    {data ? (
                        <Badge tone="accent">
                            {t.sharing.versionLabel} V{data.currentVersionNumber}
                        </Badge>
                    ) : null}
                </div>
                <div className="flex flex-wrap gap-2">
                    {data?.remixAllowed && state.failure !== "SHARE_REVOKED_OR_EXPIRED" ? (
                        <Button
                            disabled={
                                state.remixing ||
                                state.status !== "ready" ||
                                state.failure === "BASE_VERSION_STALE"
                            }
                            onClick={() => void state.remix()}
                        >
                            {state.remixing ? t.sharing.remixingState : t.sharing.remixButton}
                        </Button>
                    ) : null}
                    <Button
                        variant="secondary"
                        data-testid="locale-toggle"
                        onClick={() => void setLocale(locale === "zh-CN" ? "en-US" : "zh-CN")}
                    >
                        {t.common.switchLanguage}
                    </Button>
                </div>
            </header>
            <main className="flex flex-1 flex-col p-4">
                <ShareDetails shareToken={shareToken} state={state} />
            </main>
        </div>
    );
}

export function PublicSharePage() {
    const { shareToken = "" } = useParams();
    return <SharePageContent key={shareToken} shareToken={shareToken} />;
}
