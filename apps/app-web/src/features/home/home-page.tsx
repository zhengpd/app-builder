import { useCallback, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowUpRight, Globe, LayoutGrid, Sparkles } from "lucide-react";
import { submitProjectRequestSchema } from "@app-builder/contracts";
import {
    AttachmentTray,
    type AttachedAsset,
} from "../../components/attachments/attachment-tray.js";
import { apiRequest } from "../../lib/api-client.js";
import { errorCode } from "../../lib/error-messages.js";
import { useRateLimit } from "../../lib/use-rate-limit.js";
import { randomUuid } from "../../lib/uuid.js";
import { RecoveryCodeEntry } from "./recovery-code-entry.js";
import { ProjectLibrary } from "./project-library.js";
import { useSession } from "../session/session-context.js";
import { useI18n } from "../../i18n/i18n-context.js";
import { Button } from "../../components/ui/button.js";
import { SegmentedControl } from "../../components/ui/tabs.js";

function TopNav({ delivered }: { delivered: boolean }) {
    const { t, locale } = useI18n();
    const { setLocale } = useSession();

    return (
        <header className="sticky top-0 z-30 border-b border-[var(--border-default)] bg-[var(--bg-surface)]/95 backdrop-blur-sm">
            <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4 sm:px-6">
                <div className="flex items-center gap-2.5">
                    <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--accent)] text-white shadow-xs">
                        <LayoutGrid className="h-4 w-4" />
                    </span>
                    <span className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
                        {t.common.appName}
                    </span>
                </div>
                <div className="flex items-center gap-2">
                    <RecoveryCodeEntry delivered={delivered} />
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
        if (!validated.success || submitting.current || rate.limited || status !== "ready") return;
        submitting.current = true;
        setBusy(true);
        setFailure(null);
        try {
            const payload = JSON.stringify(validated.data);
            if (retry.current?.payload !== payload) {
                retry.current = { payload, key: randomUuid() };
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
    if (composer.status !== "anonymous" && !composer.failure) return null;
    return (
        <div className="space-y-1.5 px-4 pb-2">
            {composer.status === "anonymous" ? (
                <div role="alert" className="flex items-center gap-2 text-xs text-[var(--danger)]">
                    <span>{sessionMessage}</span>
                    <Button variant="secondary" size="xs" onClick={() => void composer.refresh()}>
                        {t.common.retry}
                    </Button>
                </div>
            ) : null}
            {composer.failure ? (
                <p role="alert" className="text-xs text-[var(--danger)]">
                    {composer.rate.limited
                        ? `${t.home.rateLimitCountdownPrefix} ${composer.rate.remainingSec}${t.home.rateLimitCountdownSuffix}`
                        : t.errors[composer.failure]}
                </p>
            ) : null}
        </div>
    );
}

function ComposerToolbar({
    attachButton,
    mode,
    setMode,
    composer,
    disabled,
}: {
    attachButton: ReactNode;
    mode: "plan" | "build";
    setMode: (mode: "plan" | "build") => void;
    composer: ReturnType<typeof useProjectSubmit>;
    disabled: boolean;
}) {
    const { t } = useI18n();
    return (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-b-2xl border-t border-[var(--bg-subtle)] bg-[var(--bg-canvas)]/70 px-3.5 py-2.5">
            <div className="flex items-center gap-2">
                {attachButton}
                <span className="h-4 w-px bg-[var(--border-default)]" aria-hidden="true" />
                <SegmentedControl
                    ariaLabel={t.home.modeBuild}
                    value={mode}
                    onChange={setMode}
                    disabled={composer.busy}
                    options={[
                        { value: "build", label: t.home.modeBuild },
                        { value: "plan", label: t.home.modePlan },
                    ]}
                />
            </div>
            <div className="flex items-center gap-3">
                <span className="hidden text-xs text-[var(--text-muted)] sm:inline">
                    {t.home.enterHint}
                </span>
                <Button type="submit" size="sm" disabled={disabled || composer.rate.limited}>
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>
                        {composer.busy
                            ? t.home.submitBusy
                            : mode === "build"
                              ? t.home.submitButton
                              : t.home.submitPlanButton}
                    </span>
                </Button>
            </div>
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
            className="w-full resize-none border-0 bg-transparent px-4 pt-3.5 pb-2 text-sm leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />
    );
}

function PromptComposer({ draft, onChange }: { draft: string; onChange: (value: string) => void }) {
    const { t } = useI18n();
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
        <form
            onSubmit={handleSubmit}
            className="composer-shell mt-7 rounded-2xl border border-[var(--border-strong)]/90 bg-[var(--bg-surface)] shadow-xs transition-all"
        >
            <AttachmentTray
                attachments={attachments}
                onChange={setAttachments}
                onPendingChange={setHasPending}
                disabled={disabled}
                renderFooter={(attachButton) => (
                    <>
                        {hasPending ? (
                            <p role="status" className="px-4 pb-2 text-xs text-[var(--text-muted)]">
                                {t.home.attachmentPending}
                            </p>
                        ) : null}
                        <ComposerFeedback composer={composer} />
                        <ComposerToolbar
                            attachButton={attachButton}
                            mode={mode}
                            setMode={setMode}
                            composer={composer}
                            disabled={disabled || hasPending || !draft.trim()}
                        />
                    </>
                )}
            >
                <PromptInput draft={draft} onChange={onChange} disabled={composer.busy} />
            </AttachmentTray>
        </form>
    );
}

function splitExampleText(text: string): { title: string; meta: string | null } {
    const match = text.match(/^(.+?)[（(](.+)[）)]$/);
    if (!match) return { title: text, meta: null };
    return { title: match[1]!.trim(), meta: match[2]!.trim() };
}

function ExamplePrompts({ onSelect }: { onSelect: (example: string) => void }) {
    const { t } = useI18n();
    const examples = [t.home.example1, t.home.example2, t.home.example3, t.home.example4];

    return (
        <section className="mt-5">
            <div className="mb-2.5 flex items-center justify-between">
                <p className="text-xs font-medium text-[var(--text-muted)]">
                    {t.home.examplesLabel}
                </p>
                <span className="text-xs text-[var(--text-muted)]/80">{t.home.examplesHint}</span>
            </div>
            <div className="grid gap-2.5 sm:grid-cols-2">
                {examples.map((example) => {
                    const { title, meta } = splitExampleText(example);
                    return (
                        <button
                            key={example}
                            type="button"
                            onClick={() => onSelect(example)}
                            className="group flex items-start justify-between gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-left transition-all hover:border-[var(--border-strong)] hover:shadow-xs cursor-pointer"
                        >
                            <div className="min-w-0">
                                <div className="text-[13px] font-medium text-[var(--text-primary)] transition-colors group-hover:text-[var(--accent)]">
                                    {title}
                                </div>
                                {meta ? (
                                    <div className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
                                        {meta}
                                    </div>
                                ) : null}
                            </div>
                            <ArrowUpRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--accent)]" />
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
            <main className="pb-16">
                <section className="mx-auto max-w-3xl px-4 pt-10 pb-8 sm:px-6">
                    <div className="text-center">
                        <h1
                            data-testid="hero-title"
                            className="text-2xl font-semibold tracking-tight text-[var(--text-primary)] sm:text-[28px]"
                        >
                            {t.home.heroTitle}
                        </h1>
                        <p className="mt-2.5 text-sm text-[var(--text-secondary)] sm:text-[15px]">
                            {t.home.heroSubtitle}
                        </p>
                    </div>
                    <PromptComposer draft={draft} onChange={setDraft} />
                    <ExamplePrompts onSelect={setDraft} />
                </section>
                <div className="mx-auto max-w-5xl px-4 sm:px-6">
                    <ProjectLibrary onDelivered={noteDelivery} />
                </div>
            </main>
        </div>
    );
}
