import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, KeyRound, RotateCcw } from "lucide-react";
import { recoveryCodeIssueResponseSchema } from "@app-builder/contracts";
import { Button } from "../../components/ui/button.js";
import { Modal } from "../../components/ui/modal.js";
import { Popover } from "../../components/ui/popover.js";
import { useI18n } from "../../i18n/i18n-context.js";
import { apiRequest } from "../../lib/api-client.js";
import { errorCode } from "../../lib/error-messages.js";
import { randomUuid } from "../../lib/uuid.js";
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
            key.current ??= randomUuid();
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
            <code className="break-all rounded-lg bg-[var(--bg-subtle)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]">
                {code}
            </code>
            <Button
                variant="secondary"
                size="xs"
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

function RecoveryGuide({ workspaceId }: { workspaceId: string }) {
    const { t } = useI18n();
    const key = `app-builder.first-delivery-guide.${workspaceId}`;
    const [dismissed, setDismissed] = useState(() => window.localStorage.getItem(key) === "true");
    if (dismissed) return null;
    return (
        <aside className="absolute right-0 top-10 z-40 w-72 rounded-xl border border-blue-200 bg-[var(--bg-surface)] p-3 text-xs shadow-lg">
            <p className="leading-relaxed text-[var(--text-secondary)]">{t.home.guideBubbleText}</p>
            <div className="mt-2 flex justify-end">
                <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                        window.localStorage.setItem(key, "true");
                        setDismissed(true);
                    }}
                >
                    {t.home.guideBubbleDismiss}
                </Button>
            </div>
        </aside>
    );
}

function SpacePopoverBody({
    canIssue,
    onIssueOpen,
    onClosePopover,
}: {
    canIssue: boolean;
    onIssueOpen: () => void;
    onClosePopover: () => void;
}) {
    const { t } = useI18n();
    return (
        <div className="w-72 space-y-2.5">
            <div className="flex items-start gap-2.5 border-b border-[var(--bg-subtle)] pb-2.5">
                <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-[var(--success)]" />
                <div>
                    <p className="text-xs font-semibold text-[var(--text-primary)]">
                        {t.home.spaceStatusTitle}
                    </p>
                    <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">
                        {t.home.spaceStatusDesc}
                    </p>
                </div>
            </div>
            <div className="space-y-1">
                {canIssue ? (
                    <button
                        type="button"
                        onClick={() => {
                            onClosePopover();
                            onIssueOpen();
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--accent-subtle)] hover:text-[var(--accent)] cursor-pointer"
                    >
                        <KeyRound className="h-3.5 w-3.5 text-[var(--accent)]" />
                        <span>{t.home.recoveryCodeEntry}</span>
                    </button>
                ) : null}
                <Link
                    to="/recover"
                    onClick={onClosePopover}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                    <RotateCcw className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span>{t.home.recoverSpaceLink}</span>
                </Link>
            </div>
        </div>
    );
}

function RecoveryIssueModal(props: {
    open: boolean;
    hasRecoveryCode: boolean;
    issue: ReturnType<typeof useRecoveryCode>;
    onClose: () => void;
}) {
    const { open, hasRecoveryCode, issue, onClose } = props;
    const { t } = useI18n();
    const description =
        issue.code || !hasRecoveryCode
            ? t.home.recoveryCodeOnceWarning
            : t.home.recoveryCodeRotationWarning;
    return (
        <Modal
            open={open}
            onClose={onClose}
            closeLabel={t.common.close}
            title={t.home.recoveryCodeModalTitle}
            description={description}
        >
            {issue.failure ? (
                <p role="alert" className="mb-2 text-xs text-[var(--danger)]">
                    {t.errors[issue.failure]}
                </p>
            ) : null}
            {issue.code ? (
                <div className="space-y-4">
                    <RecoveryCodeValue code={issue.code} />
                    <div className="flex justify-end">
                        <Button size="sm" onClick={onClose}>
                            {t.home.recoveryCodeDone}
                        </Button>
                    </div>
                </div>
            ) : (
                <div className="flex justify-end gap-2 pt-1">
                    <Button variant="secondary" size="sm" disabled={issue.busy} onClick={onClose}>
                        {t.common.cancel}
                    </Button>
                    <Button size="sm" disabled={issue.busy} onClick={() => void issue.issue()}>
                        {issue.busy ? t.common.loading : t.common.confirm}
                    </Button>
                </div>
            )}
        </Modal>
    );
}

export function RecoveryCodeEntry({ delivered }: { delivered: boolean }) {
    const { t } = useI18n();
    const { status, session } = useSession();
    const [popoverOpen, setPopoverOpen] = useState(false);
    const [modalOpen, setModalOpen] = useState(false);
    const issue = useRecoveryCode();
    const close = () => {
        if (!issue.busy) {
            setModalOpen(false);
            issue.clear();
        }
    };
    return (
        <div className="relative">
            <Popover
                open={popoverOpen}
                onOpenChange={setPopoverOpen}
                triggerLabel={t.home.spacePillLabel}
                triggerClassName="inline-flex h-8 items-center gap-2 rounded-full border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 text-xs font-medium text-[var(--text-primary)] shadow-xs transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]"
                trigger={
                    <>
                        <span className="h-2 w-2 rounded-full bg-[var(--success)]" />
                        <span>{t.home.spacePillLabel}</span>
                        <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    </>
                }
            >
                <SpacePopoverBody
                    canIssue={status === "ready" && Boolean(session)}
                    onIssueOpen={() => setModalOpen(true)}
                    onClosePopover={() => setPopoverOpen(false)}
                />
            </Popover>
            {delivered && session && !session.workspace.hasRecoveryCode ? (
                <RecoveryGuide key={session.workspace.id} workspaceId={session.workspace.id} />
            ) : null}
            <RecoveryIssueModal
                open={modalOpen}
                hasRecoveryCode={Boolean(session?.workspace.hasRecoveryCode)}
                issue={issue}
                onClose={close}
            />
        </div>
    );
}
