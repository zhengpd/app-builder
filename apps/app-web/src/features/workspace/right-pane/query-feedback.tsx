import { AlertCircle, Loader2 } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { ApiClientError } from "../../../lib/api-client.js";
import { errorCode } from "../../../lib/error-messages.js";

export function QueryFeedback({
    error,
    pending,
    retry,
}: {
    error: unknown;
    pending: boolean;
    retry: () => void;
}) {
    const { t } = useI18n();
    if (error) {
        const traceId = error instanceof ApiClientError ? error.traceId : undefined;
        return (
            <div className="p-4">
                <div
                    role="alert"
                    className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-red-200/80 bg-red-50/40 px-3.5 py-2.5 text-xs"
                >
                    <span className="flex min-w-0 items-center gap-2 text-[var(--danger)]">
                        <AlertCircle className="h-4 w-4 shrink-0" />
                        <span>{t.errors[errorCode(error) ?? "INTERNAL_ERROR"]}</span>
                        {traceId ? (
                            <code className="font-mono text-[10px] text-[var(--text-muted)]">
                                #{traceId}
                            </code>
                        ) : null}
                    </span>
                    <Button size="xs" variant="secondary" onClick={retry}>
                        {t.common.retry}
                    </Button>
                </div>
            </div>
        );
    }
    return pending ? (
        <div role="status" className="flex items-center gap-2 p-4 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
            <span>{t.common.loading}</span>
        </div>
    ) : null;
}
