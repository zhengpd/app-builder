import { useI18n } from "../../../i18n/i18n-context.js";
import { errorCode } from "../../../lib/error-messages.js";
import { Button } from "../../../components/ui/button.js";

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
        return (
            <div role="alert" className="flex flex-wrap items-center gap-2 p-3 text-sm">
                <span>{t.errors[errorCode(error) ?? "INTERNAL_ERROR"]}</span>
                <Button variant="secondary" onClick={retry}>
                    {t.common.retry}
                </Button>
            </div>
        );
    }
    return pending ? (
        <p role="status" className="p-3 text-sm">
            {t.common.loading}
        </p>
    ) : null;
}
