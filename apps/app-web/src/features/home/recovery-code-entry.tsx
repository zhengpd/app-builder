import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { KeyRound, ShieldCheck } from "lucide-react";
import { recoveryCodeIssueResponseSchema } from "@app-builder/contracts";
import { Button } from "../../components/ui/button.js";
import { Modal } from "../../components/ui/modal.js";
import { useI18n } from "../../i18n/i18n-context.js";
import { apiRequest } from "../../lib/api-client.js";
import { errorCode } from "../../lib/error-messages.js";
import { useSession } from "../session/session-context.js";

function useRecoveryCode() {
    const { refresh } = useSession();
    const key = useRef<string | null>(null);
    const inFlight = useRef(false);
    const [code, setCode] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<ReturnType<typeof errorCode>>(null);
    async function issue() {
        if (inFlight.current) return;
        inFlight.current = true;
        setBusy(true);
        setFailure(null);
        try {
            key.current ??= crypto.randomUUID();
            const { data } = await apiRequest("/api/v1/workspace/recovery-code", {
                method: "POST",
                idempotencyKey: key.current,
                schema: recoveryCodeIssueResponseSchema,
            });
            setCode(data.recoveryCode);
            key.current = null;
            void refresh();
        } catch (error) {
            setFailure(errorCode(error) ?? "INTERNAL_ERROR");
        } finally {
            inFlight.current = false;
            setBusy(false);
        }
    }
    return {
        code,
        busy,
        failure,
        issue,
        clear: () => {
            setCode(null);
            setFailure(null);
        },
    };
}

function RecoveryCodeValue({ code }: { code: string }) {
    const { t } = useI18n();
    const [copied, setCopied] = useState(false);
    return (
        <div className="flex flex-wrap items-center gap-2">
            <code className="break-all rounded bg-[var(--bg-subtle)] p-2">{code}</code>
            <Button
                variant="secondary"
                onClick={() => {
                    void navigator.clipboard?.writeText(code).then(
                        () => setCopied(true),
                        () => setCopied(false),
                    );
                }}
            >
                {copied ? t.common.copied : t.common.copy}
            </Button>
        </div>
    );
}

function RecoveryCodeModal({
    open,
    hasCode,
    issue,
    onClose,
}: {
    open: boolean;
    hasCode: boolean;
    issue: ReturnType<typeof useRecoveryCode>;
    onClose: () => void;
}) {
    const { t } = useI18n();
    return (
        <Modal
            open={open}
            onClose={onClose}
            closeLabel={t.common.close}
            title={t.home.recoveryCodeModalTitle}
            description={
                issue.code || !hasCode
                    ? t.home.recoveryCodeOnceWarning
                    : t.home.recoveryCodeRotationWarning
            }
        >
            {issue.failure ? <p role="alert">{t.errors[issue.failure]}</p> : null}
            {issue.code ? (
                <div className="space-y-3">
                    <RecoveryCodeValue code={issue.code} />
                    <Button onClick={onClose}>{t.home.recoveryCodeDone}</Button>
                </div>
            ) : (
                <Button disabled={issue.busy} onClick={() => void issue.issue()}>
                    {issue.busy ? t.common.loading : t.common.confirm}
                </Button>
            )}
        </Modal>
    );
}

export function RecoveryCodeEntry({ delivered }: { delivered: boolean }) {
    const { t } = useI18n();
    const { status, session } = useSession();
    const [open, setOpen] = useState(false);
    const issue = useRecoveryCode();
    function close() {
        if (!issue.busy) {
            setOpen(false);
            issue.clear();
        }
    }
    return (
        <>
            <Link
                to="/recover"
                className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
                <KeyRound aria-hidden="true" className="h-3.5 w-3.5" />
                <span>{t.home.recoverSpaceLink}</span>
            </Link>
            {status === "ready" && session ? (
                <Button
                    variant="ghost"
                    className="gap-1.5 px-2.5 py-1.5 text-xs"
                    onClick={() => setOpen(true)}
                >
                    <ShieldCheck aria-hidden="true" className="h-3.5 w-3.5" />
                    <span>{t.home.recoveryCodeEntry}</span>
                </Button>
            ) : null}
            {delivered && session && !session.workspace.hasRecoveryCode ? (
                <RecoveryGuide key={session.workspace.id} workspaceId={session.workspace.id} />
            ) : null}
            <RecoveryCodeModal
                open={open}
                hasCode={!!session?.workspace.hasRecoveryCode}
                issue={issue}
                onClose={close}
            />
        </>
    );
}

function RecoveryGuide({ workspaceId }: { workspaceId: string }) {
    const { t } = useI18n();
    const key = `app-builder.first-delivery-guide.${workspaceId}`;
    const [dismissed, setDismissed] = useState(() => window.localStorage.getItem(key) === "true");
    if (dismissed) return null;
    return (
        <aside className="basis-full rounded-lg border border-[var(--border-default)] p-2 text-xs">
            <p>{t.home.guideBubbleText}</p>
            <Button
                variant="ghost"
                onClick={() => {
                    window.localStorage.setItem(key, "true");
                    setDismissed(true);
                }}
            >
                {t.home.guideBubbleDismiss}
            </Button>
        </aside>
    );
}
