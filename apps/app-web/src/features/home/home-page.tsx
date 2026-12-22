import { useCallback, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowUpRight, Globe, Sparkles } from "lucide-react";
import { submitProjectRequestSchema } from "@app-builder/contracts";
import {
    AttachmentTray,
    type AttachedAsset,
} from "../../components/attachments/attachment-tray.js";
import { apiRequest } from "../../lib/api-client.js";
import { cn } from "../../lib/cn.js";
import { errorCode } from "../../lib/error-messages.js";
import { useRateLimit } from "../../lib/use-rate-limit.js";
import { RecoveryCodeEntry } from "./recovery-code-entry.js";
import { ProjectLibrary } from "./project-library.js";
import { useSession } from "../session/session-context.js";
import { useI18n } from "../../i18n/i18n-context.js";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { Card } from "../../components/ui/card.js";

function TopNav({ delivered }: { delivered: boolean }) {
    const { t, locale } = useI18n();
    const { setLocale } = useSession();

    return (
        <header className="border-b border-[var(--border-default)] bg-[var(--bg-surface)]">
            <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-3">
                <div className="flex items-center gap-2.5">
                    <span className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
                        {t.common.appName}
                    </span>
                    <Badge tone="neutral">{t.common.anonymousWorkspace}</Badge>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                    <RecoveryCodeEntry delivered={delivered} />
                    <Button
                        variant="ghost"
                        data-testid="locale-toggle"
                        onClick={() => void setLocale(locale === "zh-CN" ? "en-US" : "zh-CN")}
                        className="gap-1.5 px-2.5 py-1.5 text-xs"
                    >
                        <Globe aria-hidden="true" className="h-3.5 w-3.5" />
                        <span>{t.common.switchLanguage}</span>
                    </Button>
                </div>
            </div>
        </header>
    );
}

function useProjectSubmit() {
    const { status, error: sessionError, refresh } = useSession();
    const navigate = useNavigate();
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<keyof ReturnType<typeof useI18n>["t"]["errors"] | null>(
        null,
    );
    const submitting = useRef(false);
    const retry = useRef<{ payload: string; key: string } | null>(null);
    const rate = useRateLimit();

    async function submit(draft: string, mode: "plan" | "build", attachments: AttachedAsset[]) {
        const validated = submitProjectRequestSchema.safeParse({
            prompt: draft,
            mode,
            assets: attachments.map(({ assetId, usageKind }) => ({ assetId, usageKind })),
        });
        if (!validated.success || submitting.current || rate.limited || status !== "ready") {
            return;
        }
        submitting.current = true;
        setBusy(true);
        setFailure(null);
        try {
            const payload = JSON.stringify(validated.data);
            if (retry.current?.payload !== payload) {
                retry.current = { payload, key: crypto.randomUUID() };
            }
            const { data } = await apiRequest<{ projectId: string }>("/api/v1/projects/submit", {
                method: "POST",
                body: validated.data,
                idempotencyKey: retry.current.key,
            });
            navigate(`/projects/${encodeURIComponent(data.projectId)}`);
        } catch (error) {
            rate.notifyError(error);
            setFailure(errorCode(error) ?? "INTERNAL_ERROR");
        } finally {
            submitting.current = false;
            setBusy(false);
        }
    }
    return { submit, busy, failure, rate, status, sessionError, refresh };
}

function ComposerFeedback({ composer }: { composer: ReturnType<typeof useProjectSubmit> }) {
    const { t } = useI18n();
    const sessionCode = errorCode(composer.sessionError);
    const sessionMessage =
        sessionCode && sessionCode !== "INTERNAL_ERROR"
            ? t.errors[sessionCode]
            : t.home.sessionBootstrapFailed;
    return (
        <>
            {composer.status === "anonymous" ? (
                <div role="alert" className="flex items-center gap-2 text-sm text-[var(--danger)]">
                    <span>{sessionMessage}</span>
                    <Button variant="secondary" onClick={() => void composer.refresh()}>
                        {t.common.retry}
                    </Button>
                </div>
            ) : null}
            {composer.failure ? (
                <p role="alert" className="text-sm text-[var(--danger)]">
                    {composer.rate.limited
                        ? `${t.home.rateLimitCountdownPrefix} ${composer.rate.remainingSec}${t.home.rateLimitCountdownSuffix}`
                        : t.errors[composer.failure]}
                </p>
            ) : null}
        </>
    );
}

function ModeToggle({
    mode,
    setMode,
    disabled,
}: {
    mode: "plan" | "build";
    setMode: (mode: "plan" | "build") => void;
    disabled: boolean;
}) {
    const { t } = useI18n();
    return (
        <div role="group" className="inline-flex items-center rounded-lg bg-[var(--bg-subtle)] p-1">
            {(["build", "plan"] as const).map((option) => (
                <button
                    key={option}
                    type="button"
                    aria-pressed={mode === option}
                    disabled={disabled}
                    onClick={() => setMode(option)}
                    className={cn(
                        "rounded-md px-3 py-1 text-xs font-medium transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
                        mode === option
                            ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
                    )}
                >
                    {option === "build" ? t.home.modeBuild : t.home.modePlan}
                </button>
            ))}
        </div>
    );
}

function ComposerControls({
    mode,
    setMode,
    composer,
    disabled,
    attachButton,
}: {
    mode: "plan" | "build";
    setMode: (mode: "plan" | "build") => void;
    composer: ReturnType<typeof useProjectSubmit>;
    disabled: boolean;
    attachButton: ReactNode;
}) {
    const { t } = useI18n();
    const ctaLabel = composer.busy
        ? t.home.submitBusy
        : mode === "build"
          ? t.home.submitButton
          : t.home.submitPlanButton;

    return (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] bg-[var(--bg-canvas)]/50 px-3 py-2.5">
            <div className="flex items-center gap-2">
                {attachButton}
                <span aria-hidden="true" className="h-4 w-px bg-[var(--border-default)]" />
                <ModeToggle mode={mode} setMode={setMode} disabled={composer.busy} />
            </div>
            <Button
                type="submit"
                disabled={disabled || composer.rate.limited}
                className="px-4 py-1.5 text-sm"
            >
                <Sparkles aria-hidden="true" className="h-4 w-4" />
                <span>{ctaLabel}</span>
            </Button>
        </div>
    );
}

function PromptInput({
    draft,
    onChange,
    disabled,
}: {
    draft: string;
    onChange: (value: string) => void;
    disabled: boolean;
}) {
    const { t } = useI18n();
    return (
        <textarea
            data-testid="prompt-input"
            value={draft}
            onChange={(event) => onChange(event.target.value)}
            placeholder={t.home.promptPlaceholder}
            aria-label={t.home.heroTitle}
            maxLength={20000}
            disabled={disabled}
            onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                }
            }}
            rows={4}
            className="w-full resize-none border-0 bg-transparent px-4 pt-4 pb-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
    );
}

function ComposerAlerts({
    hasPending,
    composer,
}: {
    hasPending: boolean;
    composer: ReturnType<typeof useProjectSubmit>;
}) {
    const { t } = useI18n();
    if (!hasPending && composer.status !== "anonymous" && !composer.failure) return null;
    return (
        <div className="space-y-1.5 px-4 pb-2.5">
            {hasPending ? (
                <p role="status" className="text-xs text-[var(--text-secondary)]">
                    {t.home.attachmentPending}
                </p>
            ) : null}
            <ComposerFeedback composer={composer} />
        </div>
    );
}

function PromptComposer({ draft, onChange }: { draft: string; onChange: (value: string) => void }) {
    const [mode, setMode] = useState<"plan" | "build">("build");
    const [attachments, setAttachments] = useState<AttachedAsset[]>([]);
    const [hasPending, setHasPending] = useState(false);
    const composer = useProjectSubmit();
    const disabled = composer.busy || composer.status !== "ready";

    function handleSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!hasPending) void composer.submit(draft, mode, attachments);
    }

    return (
        <Card className="mt-6 overflow-hidden transition-all focus-within:border-[var(--accent)] focus-within:ring-2 focus-within:ring-[var(--accent-subtle)]">
            <form onSubmit={handleSubmit}>
                <AttachmentTray
                    attachments={attachments}
                    onChange={setAttachments}
                    onPendingChange={setHasPending}
                    disabled={disabled}
                    renderFooter={(attachButton) => (
                        <>
                            <ComposerAlerts hasPending={hasPending} composer={composer} />
                            <ComposerControls
                                mode={mode}
                                setMode={setMode}
                                composer={composer}
                                disabled={disabled || hasPending || !draft.trim()}
                                attachButton={attachButton}
                            />
                        </>
                    )}
                >
                    <PromptInput draft={draft} onChange={onChange} disabled={composer.busy} />
                </AttachmentTray>
            </form>
        </Card>
    );
}

function splitExamplePrompt(example: string): { title: string; tags: string | null } {
    const match = /^(.+?)\s*[（(](.+)[）)]$/.exec(example);
    if (!match) return { title: example, tags: null };
    return { title: match[1] ?? example, tags: match[2] ?? null };
}

function ExamplePrompts({ onSelect }: { onSelect: (example: string) => void }) {
    const { t } = useI18n();
    const examples = [t.home.example1, t.home.example2, t.home.example3, t.home.example4];

    return (
        <section className="mt-5">
            <p className="mb-2.5 text-xs font-medium uppercase tracking-wide text-[var(--text-muted)]">
                {t.home.examplesLabel}
            </p>
            <div className="grid gap-2.5 sm:grid-cols-2">
                {examples.map((example) => {
                    const { title, tags } = splitExamplePrompt(example);
                    return (
                        <button
                            key={example}
                            type="button"
                            onClick={() => onSelect(example)}
                            className="group flex items-start justify-between gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-left transition-colors hover:border-[var(--border-strong)] cursor-pointer"
                        >
                            <span className="min-w-0">
                                <span className="block truncate text-sm font-medium text-[var(--text-primary)]">
                                    {title}
                                </span>
                                {tags ? (
                                    <span className="mt-0.5 block truncate text-xs text-[var(--text-muted)]">
                                        {tags}
                                    </span>
                                ) : null}
                            </span>
                            <ArrowUpRight
                                aria-hidden="true"
                                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--text-primary)]"
                            />
                        </button>
                    );
                })}
            </div>
        </section>
    );
}

export function HomePage() {
    const { t } = useI18n();
    const [draft, setDraft] = useState("");
    const { session } = useSession();
    const [deliveredWorkspace, setDeliveredWorkspace] = useState<string | null>(null);
    const workspaceId = session?.workspace.id;
    const noteDelivery = useCallback(() => {
        if (workspaceId) setDeliveredWorkspace(workspaceId);
    }, [workspaceId]);

    return (
        <div className="min-h-screen bg-[var(--bg-canvas)]">
            <TopNav delivered={deliveredWorkspace === workspaceId} />
            <main>
                <div className="mx-auto max-w-3xl px-6 pt-10 pb-6">
                    <div className="text-center">
                        <h1
                            data-testid="hero-title"
                            className="text-3xl font-semibold tracking-tight text-[var(--text-primary)]"
                        >
                            {t.home.heroTitle}
                        </h1>
                        <p className="mt-2.5 text-sm text-[var(--text-secondary)] sm:text-base">
                            {t.home.heroSubtitle}
                        </p>
                    </div>
                    <PromptComposer draft={draft} onChange={setDraft} />
                    <ExamplePrompts onSelect={setDraft} />
                </div>
                <div className="mx-auto max-w-5xl px-6 pb-16">
                    <ProjectLibrary onDelivered={noteDelivery} />
                </div>
            </main>
        </div>
    );
}
