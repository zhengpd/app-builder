import { Link, Navigate, Route, Routes, useParams } from "react-router-dom";
import { ArrowLeft, Globe } from "lucide-react";
import { useI18n } from "../i18n/i18n-context.js";
import { Button } from "../components/ui/button.js";
import { Card } from "../components/ui/card.js";
import { HomePage } from "../features/home/home-page.js";

function PlaceholderShell({ title, detail }: { title: string; detail?: string }) {
    const { t, toggleLocale } = useI18n();

    return (
        <div className="min-h-screen bg-[var(--bg-canvas)] px-6 py-12">
            <div className="mx-auto max-w-xl">
                <Card className="p-6 space-y-4">
                    <div className="flex items-center justify-between">
                        <h1 className="text-xl font-semibold text-[var(--text-primary)]">
                            {title}
                        </h1>
                        <Button variant="secondary" onClick={toggleLocale}>
                            <Globe className="h-4 w-4" />
                            <span>{t.common.switchLanguage}</span>
                        </Button>
                    </div>
                    {detail ? (
                        <p className="font-mono text-xs text-[var(--text-muted)]">{detail}</p>
                    ) : null}
                    <Link
                        to="/"
                        className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--accent)] hover:underline"
                    >
                        <ArrowLeft className="h-4 w-4" />
                        <span>{t.common.backHome}</span>
                    </Link>
                </Card>
            </div>
        </div>
    );
}

function ProjectRouteShell() {
    const { t } = useI18n();
    const { projectId } = useParams();
    return <PlaceholderShell title={t.workspace.workspaceTitle} detail={projectId} />;
}

function ShareRouteShell() {
    const { t } = useI18n();
    const { shareToken } = useParams();
    return <PlaceholderShell title={t.sharing.publicTitle} detail={shareToken} />;
}

function RecoveryRouteShell() {
    const { t } = useI18n();
    return (
        <PlaceholderShell
            title={t.recovery.title}
            detail={`${t.recovery.step1} -> ${t.recovery.step2}`}
        />
    );
}

export function AppRoutes() {
    return (
        <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/projects/:projectId" element={<ProjectRouteShell />} />
            <Route path="/s/:shareToken" element={<ShareRouteShell />} />
            <Route path="/recover" element={<RecoveryRouteShell />} />
            <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
    );
}
