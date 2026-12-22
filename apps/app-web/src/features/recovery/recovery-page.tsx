import { useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ArrowLeft, Check, CheckCircle2, Copy, Globe, KeyRound, ShieldAlert } from "lucide-react";
import {
    recoveryConfirmResponseSchema,
    recoveryInitiateResponseSchema,
} from "@app-builder/contracts";
import { useI18n } from "../../i18n/i18n-context.js";
import { ApiClientError, apiRequest } from "../../lib/api-client.js";
import { randomUuid } from "../../lib/uuid.js";
import { useSession } from "../session/session-context.js";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { Card } from "../../components/ui/card.js";

type RecoveryStage = "step1" | "step2" | "completed";

interface PendingAttempt {
    attemptId: string;
    pendingNewCode: string;
    confirmationKey: string;
    expiresAt: string;
}

function RecoveryHeader() {
    const { t, locale } = useI18n();
    const { setLocale } = useSession();
    return (
        <header className="sticky top-0 z-30 border-b border-[var(--border-default)] bg-[var(--bg-surface)]/95 backdrop-blur-sm">
            <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4 sm:px-6">
                <Link
                    to="/"
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                    <ArrowLeft className="h-4 w-4" />
                    <span>{t.common.backHome}</span>
                </Link>
                <Button
                    variant="ghost"
                    size="sm"
                    data-testid="locale-toggle"
                    onClick={() => void setLocale(locale === "zh-CN" ? "en-US" : "zh-CN")}
                    className="px-2.5 text-xs"
                >
                    <Globe className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span>{t.common.switchLanguage}</span>
                </Button>
            </div>
        </header>
    );
}

function Step1Form(props: {
    oldCode: string;
    submitting: boolean;
    onChange: (value: string) => void;
    onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
    const { t } = useI18n();
    return (
        <form onSubmit={props.onSubmit} className="space-y-4">
            <div className="space-y-1.5">
                <label
                    htmlFor="recovery-old-code"
                    className="text-xs font-medium text-[var(--text-secondary)]"
                >
                    {t.recovery.oldCodeLabel}
                </label>
                <input
                    id="recovery-old-code"
                    data-testid="recovery-old-code-input"
                    maxLength={128}
                    disabled={props.submitting}
                    value={props.oldCode}
                    onChange={(event) => props.onChange(event.target.value)}
                    placeholder={t.recovery.oldCodePlaceholder}
                    className="h-9 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 font-mono text-[13px] text-[var(--text-primary)] shadow-xs transition-colors focus:border-[var(--accent)] focus:outline-none"
                />
            </div>
            <Button
                type="submit"
                size="md"
                disabled={props.submitting || props.oldCode.trim().length < 8}
                className="w-full"
            >
                <KeyRound className="h-4 w-4" />
                <span>
                    {props.submitting ? t.recovery.verifyingButton : t.recovery.verifyButton}
                </span>
            </Button>
        </form>
    );
}

function NewCodeCopyBox({ code }: { code: string }) {
    const { t } = useI18n();
    const [copied, setCopied] = useState(false);
    const handleCopy = () => {
        void navigator.clipboard?.writeText(code).then(
            () => setCopied(true),
            () => setCopied(false),
        );
    };

    return (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 space-y-2">
            <p className="text-xs font-semibold text-[var(--warning)]">{t.recovery.newCodeTitle}</p>
            <p className="text-xs text-[var(--text-secondary)]">{t.recovery.newCodeWarning}</p>
            <div className="flex items-center gap-2 pt-1">
                <code
                    data-testid="recovery-new-code"
                    className="flex-1 rounded-lg border border-amber-200 bg-[var(--bg-surface)] px-3 py-2 font-mono text-sm font-semibold text-[var(--text-primary)]"
                >
                    {code}
                </code>
                <Button variant="secondary" size="sm" onClick={handleCopy}>
                    {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copied ? t.common.copied : t.recovery.copyNewCode}</span>
                </Button>
            </div>
        </div>
    );
}

function Step2Confirm(props: {
    attempt: PendingAttempt;
    savedChecked: boolean;
    retryClaim: boolean;
    submitting: boolean;
    onToggleSaved: (checked: boolean) => void;
    onConfirm: () => void;
    onAbort: () => void;
}) {
    const { t } = useI18n();
    return (
        <div className="space-y-4">
            <NewCodeCopyBox code={props.attempt.pendingNewCode} />
            {props.retryClaim ? <p role="status">{t.recovery.offlineRetryHint}</p> : null}
            <label className="flex items-center gap-2 text-xs text-[var(--text-primary)] cursor-pointer">
                <input
                    type="checkbox"
                    checked={props.savedChecked}
                    onChange={(e) => props.onToggleSaved(e.target.checked)}
                />
                <span>{t.recovery.savedCheckbox}</span>
            </label>
            <div className="flex flex-wrap items-center gap-2">
                <Button
                    variant="primary"
                    disabled={!props.savedChecked || props.submitting}
                    onClick={props.onConfirm}
                    className="flex-1"
                >
                    {props.retryClaim
                        ? t.recovery.retryClaimButton
                        : t.recovery.confirmSwitchButton}
                </Button>
                <Button
                    variant="danger"
                    disabled={props.submitting || props.retryClaim}
                    onClick={props.onAbort}
                >
                    {t.recovery.abortButton}
                </Button>
            </div>
        </div>
    );
}

function RecoveryCompletedView() {
    const { t } = useI18n();
    return (
        <div className="space-y-4 text-center py-4">
            <CheckCircle2 className="mx-auto h-10 w-10 text-[var(--success)]" />
            <div className="space-y-1">
                <h2 className="text-base font-semibold text-[var(--text-primary)]">
                    {t.recovery.completedTitle}
                </h2>
                <p className="text-xs text-[var(--text-secondary)]">
                    {t.recovery.completedSubtitle}
                </p>
            </div>
            <Link
                to="/"
                className="inline-flex items-center justify-center rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white hover:bg-[var(--accent-hover)]"
            >
                {t.recovery.goHomeButton}
            </Link>
        </div>
    );
}

interface RecoveryActionState {
    attempt: PendingAttempt | null;
    setSubmitting: (v: boolean) => void;
    setErrorMessage: (v: string | null) => void;
    setNotice: (v: string | null) => void;
    setAttempt: (v: PendingAttempt | null) => void;
    setSavedChecked: (v: boolean) => void;
    setStage: (v: RecoveryStage) => void;
}

async function runInitiateRecovery(
    state: RecoveryActionState,
    errors: Record<string, string>,
    oldCode: string,
    idempotencyKey: string,
) {
    state.setSubmitting(true);
    state.setErrorMessage(null);
    state.setNotice(null);
    try {
        const res = await apiRequest("/api/v1/workspace/recovery/initiate", {
            method: "POST",
            body: { recoveryCode: oldCode.trim() },
            idempotencyKey,
            schema: recoveryInitiateResponseSchema,
        });
        state.setAttempt({ ...res.data, confirmationKey: randomUuid() });
        state.setStage("step2");
    } catch (err) {
        const code = err instanceof ApiClientError ? err.code : "INTERNAL_ERROR";
        state.setErrorMessage(errors[code] ?? errors.INTERNAL_ERROR ?? null);
    } finally {
        state.setSubmitting(false);
    }
}

async function runConfirmRecovery(
    state: RecoveryActionState,
    errors: Record<string, string>,
    setRetryClaim: (retry: boolean) => void,
    onLocale: (locale: "zh-CN" | "en-US") => void,
) {
    if (!state.attempt) {
        return;
    }
    state.setSubmitting(true);
    state.setErrorMessage(null);
    try {
        const res = await apiRequest("/api/v1/workspace/recovery/confirm", {
            method: "POST",
            body: { attemptId: state.attempt.attemptId },
            schema: recoveryConfirmResponseSchema,
            idempotencyKey: state.attempt.confirmationKey,
        });
        onLocale(res.data.locale);
        state.setAttempt(null);
        state.setStage("completed");
    } catch (err) {
        const code = err instanceof ApiClientError ? err.code : "INTERNAL_ERROR";
        if (!(err instanceof ApiClientError) || err.status >= 500) {
            setRetryClaim(true);
        } else if (err.status === 401 || err.status === 404 || err.status === 410) {
            setRetryClaim(false);
            state.setAttempt(null);
            state.setSavedChecked(false);
            state.setStage("step1");
        }
        state.setErrorMessage(errors[code] ?? errors.INTERNAL_ERROR ?? null);
    } finally {
        state.setSubmitting(false);
    }
}

async function runAbortRecovery(
    state: RecoveryActionState,
    abortedNotice: string,
    errors: Record<string, string>,
) {
    if (!state.attempt) {
        return;
    }
    state.setSubmitting(true);
    try {
        await apiRequest("/api/v1/workspace/recovery/abort", {
            method: "POST",
            body: { attemptId: state.attempt.attemptId },
        });
        state.setErrorMessage(null);
        state.setAttempt(null);
        state.setSavedChecked(false);
        state.setStage("step1");
        state.setNotice(abortedNotice);
    } catch (err) {
        const code = err instanceof ApiClientError ? err.code : "INTERNAL_ERROR";
        state.setErrorMessage(errors[code] ?? errors.INTERNAL_ERROR ?? null);
    } finally {
        state.setSubmitting(false);
    }
}

function RecoveryCardHeader({
    stage,
    errorMessage,
    notice,
}: {
    stage: RecoveryStage;
    errorMessage: string | null;
    notice: string | null;
}) {
    const { t } = useI18n();
    const step2Tone = stage === "step2" ? "accent" : stage === "completed" ? "success" : "neutral";

    return (
        <>
            <div className="space-y-1">
                <h1 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">
                    {t.recovery.title}
                </h1>
                <p className="text-[13px] leading-relaxed text-[var(--text-secondary)]">
                    {t.recovery.subtitle}
                </p>
            </div>
            <div className="flex items-center gap-2 text-xs">
                <Badge tone={stage === "step1" ? "accent" : "success"}>1. {t.recovery.step1}</Badge>
                <span className="text-[var(--text-muted)]">/</span>
                <Badge tone={step2Tone}>2. {t.recovery.step2}</Badge>
            </div>
            {errorMessage ? (
                <div
                    role="alert"
                    className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-[var(--danger)]"
                >
                    <ShieldAlert className="h-4 w-4 shrink-0" />
                    <span>{errorMessage}</span>
                </div>
            ) : null}
            {notice ? (
                <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-3 text-xs text-[var(--text-secondary)]">
                    {notice}
                </div>
            ) : null}
        </>
    );
}

interface RecoveryStageBodyProps {
    stage: RecoveryStage;
    oldCode: string;
    attempt: PendingAttempt | null;
    savedChecked: boolean;
    retryClaim: boolean;
    submitting: boolean;
    onOldCodeChange: (v: string) => void;
    onSavedCheckedChange: (v: boolean) => void;
    onVerify: (event: FormEvent<HTMLFormElement>) => void;
    onConfirm: () => void;
    onAbort: () => void;
}

function RecoveryStageBody(props: RecoveryStageBodyProps) {
    if (props.stage === "step1") {
        return (
            <Step1Form
                oldCode={props.oldCode}
                submitting={props.submitting}
                onChange={props.onOldCodeChange}
                onSubmit={props.onVerify}
            />
        );
    }
    if (props.stage === "step2" && props.attempt) {
        return (
            <Step2Confirm
                attempt={props.attempt}
                savedChecked={props.savedChecked}
                retryClaim={props.retryClaim}
                submitting={props.submitting}
                onToggleSaved={props.onSavedCheckedChange}
                onConfirm={props.onConfirm}
                onAbort={props.onAbort}
            />
        );
    }
    return <RecoveryCompletedView />;
}

function useRecoveryNavigation() {
    const navigate = useNavigate();
    const { setLocale } = useI18n();
    const { refresh } = useSession();
    return (locale: "zh-CN" | "en-US") => {
        setLocale(locale);
        void refresh().then(() => navigate("/", { replace: true }));
    };
}

function useRecoveryCodeInput() {
    const [oldCode, setOldCode] = useState("");
    const initiateKey = useRef<string | null>(null);
    const changeCode = (code: string) => {
        if (code.trim() !== oldCode.trim()) initiateKey.current = null;
        setOldCode(code);
    };
    return { oldCode, changeCode, initiateKey };
}

function useRecoveryFlow() {
    const { t } = useI18n();
    const completeRecovery = useRecoveryNavigation();
    const { oldCode, changeCode, initiateKey } = useRecoveryCodeInput();
    const [stage, setStage] = useState<RecoveryStage>("step1");
    const [attempt, setAttempt] = useState<PendingAttempt | null>(null);
    const [savedChecked, setSavedChecked] = useState(false);
    const [retryClaim, setRetryClaim] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);

    const stateBag: RecoveryActionState = {
        attempt,
        setSubmitting,
        setErrorMessage,
        setNotice,
        setAttempt,
        setSavedChecked,
        setStage: (next) => {
            if (next === "step2") initiateKey.current = null;
            setStage(next);
        },
    };

    function verify(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (submitting) return;
        initiateKey.current ??= randomUuid();
        void runInitiateRecovery(stateBag, t.errors, oldCode, initiateKey.current);
    }

    const body: RecoveryStageBodyProps = {
        stage,
        oldCode,
        attempt,
        savedChecked,
        retryClaim,
        submitting,
        onOldCodeChange: changeCode,
        onSavedCheckedChange: setSavedChecked,
        onVerify: verify,
        onConfirm: () => {
            if (savedChecked && !submitting)
                void runConfirmRecovery(stateBag, t.errors, setRetryClaim, completeRecovery);
        },
        onAbort: () => void runAbortRecovery(stateBag, t.recovery.abortedNotice, t.errors),
    };
    return { body, errorMessage, notice };
}

export function RecoveryPage() {
    const { body, errorMessage, notice } = useRecoveryFlow();
    return (
        <div className="min-h-screen bg-[var(--bg-canvas)]">
            <RecoveryHeader />
            <main className="mx-auto max-w-xl px-6 py-12">
                <Card className="p-6 space-y-5">
                    <RecoveryCardHeader
                        stage={body.stage}
                        errorMessage={errorMessage}
                        notice={notice}
                    />
                    <RecoveryStageBody {...body} />
                </Card>
            </main>
        </div>
    );
}
