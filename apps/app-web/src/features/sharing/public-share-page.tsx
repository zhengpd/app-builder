import { useState } from "react";
import { useParams } from "react-router-dom";
import { CopyPlus, Globe, LogIn, LogOut, ShieldCheck } from "lucide-react";
import { useI18n } from "../../i18n/i18n-context.js";
import { ApiClientError, apiRequest } from "../../lib/api-client.js";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { Card } from "../../components/ui/card.js";

function buildDemoSrcDoc(shareToken: string): string {
    const safeToken = shareToken.replace(/</g, "&lt;");
    return `<!doctype html><html lang="en"><head><meta charset="utf-8" /><style>
body{font-family:system-ui,sans-serif;margin:0;padding:32px;background:#f8fafc;color:#0f172a;}
.panel{max-width:720px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;}
</style></head><body><div class="panel"><h2>Shared Demo (${safeToken})</h2><p>Isolated visitor demo session active.</p></div></body></html>`;
}

function ShareHeaderActions(props: {
    demoActive: boolean;
    remixing: boolean;
    onLogout: () => void;
    onReenter: () => void;
    onRemix: () => void;
}) {
    const { t, toggleLocale } = useI18n();
    const remixLabel = props.remixing ? t.sharing.remixingState : t.sharing.remixButton;

    return (
        <div className="flex items-center gap-2">
            {props.demoActive ? (
                <Button variant="ghost" onClick={props.onLogout} className="px-2.5 py-1.5 text-xs">
                    <LogOut className="h-3.5 w-3.5" />
                    <span>{t.sharing.logoutButton}</span>
                </Button>
            ) : (
                <Button
                    variant="secondary"
                    onClick={props.onReenter}
                    className="px-2.5 py-1.5 text-xs"
                >
                    <LogIn className="h-3.5 w-3.5" />
                    <span>{t.sharing.reenterButton}</span>
                </Button>
            )}
            <Button
                variant="primary"
                disabled={props.remixing}
                onClick={props.onRemix}
                className="px-3 py-1.5 text-xs"
            >
                <CopyPlus className="h-3.5 w-3.5" />
                <span>{remixLabel}</span>
            </Button>
            <Button
                variant="secondary"
                data-testid="locale-toggle"
                onClick={toggleLocale}
                className="px-3 py-1.5 text-xs"
            >
                <Globe className="h-3.5 w-3.5" />
                <span>{t.common.switchLanguage}</span>
            </Button>
        </div>
    );
}

function PublicShareHeader(props: {
    demoActive: boolean;
    remixing: boolean;
    onLogout: () => void;
    onReenter: () => void;
    onRemix: () => void;
}) {
    const { t } = useI18n();

    return (
        <header className="flex h-[52px] shrink-0 items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4">
            <div className="flex items-center gap-2.5 min-w-0">
                <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                    {t.sharing.publicTitle}
                </span>
                <Badge tone="accent" className="font-mono">
                    {t.sharing.versionLabel} V2
                </Badge>
                <Badge tone="info" className="hidden sm:inline-flex gap-1">
                    <ShieldCheck className="h-3 w-3" />
                    <span>{t.sharing.demoBadge}</span>
                </Badge>
            </div>
            <ShareHeaderActions {...props} />
        </header>
    );
}

function PublicDemoViewport({
    shareToken,
    demoActive,
    onReenter,
}: {
    shareToken: string;
    demoActive: boolean;
    onReenter: () => void;
}) {
    const { t } = useI18n();
    if (demoActive) {
        return (
            <div className="h-full w-full overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]">
                <iframe
                    title={t.sharing.publicTitle}
                    sandbox="allow-scripts allow-forms"
                    srcDoc={buildDemoSrcDoc(shareToken)}
                    className="h-full w-full border-0"
                />
            </div>
        );
    }
    return (
        <div className="flex h-full items-center justify-center">
            <Card className="max-w-md p-6 text-center space-y-4">
                <p className="text-sm text-[var(--text-secondary)]">{t.sharing.loggedOutNotice}</p>
                <Button variant="primary" onClick={onReenter}>
                    <LogIn className="h-4 w-4" />
                    <span>{t.sharing.reenterButton}</span>
                </Button>
            </Card>
        </div>
    );
}

async function requestPublicRemix(
    shareToken: string,
    successNotice: string,
    errors: Record<string, string>,
): Promise<string> {
    try {
        await apiRequest(`/api/v1/public/shares/${encodeURIComponent(shareToken)}/remix`, {
            method: "POST",
            body: { expectedVersionId: "ver_current" },
        });
        return successNotice;
    } catch (err) {
        const code = err instanceof ApiClientError ? err.code : "INTERNAL_ERROR";
        return errors[code] ?? "";
    }
}

export function PublicSharePage() {
    const { shareToken = "demo" } = useParams();
    const { t } = useI18n();
    const [demoActive, setDemoActive] = useState(true);
    const [remixing, setRemixing] = useState(false);
    const [statusNotice, setStatusNotice] = useState<string | null>(null);

    const handleReenter = () => {
        setDemoActive(true);
        setStatusNotice(null);
        void apiRequest(`/api/v1/public/shares/${encodeURIComponent(shareToken)}/demo-session`, {
            method: "POST",
            body: { reenter: true },
        }).catch(() => {});
    };

    const handleRemix = async () => {
        setRemixing(true);
        setStatusNotice(null);
        const notice = await requestPublicRemix(shareToken, t.sharing.remixSuccessNotice, t.errors);
        setStatusNotice(notice);
        setRemixing(false);
    };

    return (
        <div className="flex h-screen flex-col bg-[var(--bg-canvas)]">
            <PublicShareHeader
                demoActive={demoActive}
                remixing={remixing}
                onLogout={() => setDemoActive(false)}
                onReenter={handleReenter}
                onRemix={() => void handleRemix()}
            />
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-subtle)] px-4 py-1.5 text-xs text-[var(--text-secondary)]">
                <span>{t.sharing.demoNotice}</span>
                {statusNotice ? <Badge tone="accent">{statusNotice}</Badge> : null}
            </div>
            <main className="flex-1 overflow-hidden p-4">
                <PublicDemoViewport
                    shareToken={shareToken}
                    demoActive={demoActive}
                    onReenter={handleReenter}
                />
            </main>
        </div>
    );
}
