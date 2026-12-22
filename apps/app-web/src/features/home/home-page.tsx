import { useCallback, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { Globe, Sparkles } from "lucide-react";
import { submitProjectRequestSchema } from "@app-builder/contracts";
import {
    AttachmentTray,
    type AttachedAsset,
} from "../../components/attachments/attachment-tray.js";
import { apiRequest } from "../../lib/api-client.js";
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
                <div className="flex items-center gap-3">
                    <span className="text-base font-semibold text-[var(--text-primary)]">
                        {t.common.appName}
                    </span>
                    <Badge tone="accent">{t.common.anonymousWorkspace}</Badge>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <RecoveryCodeEntry delivered={delivered} />
                    <Button
                        variant="secondary"
                        data-testid="locale-toggle"
                        onClick={() => void setLocale(locale === "zh-CN" ? "en-US" : "zh-CN")}
                        className="px-3 py-1.5"
                    >
                        <Globe className="h-4 w-4" />
                        <span>{t.common.switchLanguage}</span>
                    </Button>
                </div>
            </div>
        </header>
    );
}

function useProjectSubmit() {
    const { status, refresh } = useSession();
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
    return { submit, busy, failure, rate, status, refresh };
}

function ComposerFeedback({ composer }: { composer: ReturnType<typeof useProjectSubmit> }) {
    const { t } = useI18n();
    return (
        <>
            {composer.status === "anonymous" ? (
                <div role="alert" className="flex items-center gap-2 text-sm">
                    <span>{t.errors.INTERNAL_ERROR}</span>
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

function ComposerControls({
    mode,
    setMode,
    composer,
    disabled,
}: {
    mode: "plan" | "build";
    setMode: (mode: "plan" | "build") => void;
    composer: ReturnType<typeof useProjectSubmit>;
    disabled: boolean;
}) {
    const { t } = useI18n();
    return (
        <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex gap-1">
                {(["build", "plan"] as const).map((option) => (
                    <Button
                        key={option}
                        variant={mode === option ? "primary" : "secondary"}
                        aria-pressed={mode === option}
                        disabled={composer.busy}
                        onClick={() => setMode(option)}
                    >
                        {option === "build" ? t.home.modeBuild : t.home.modePlan}
                    </Button>
                ))}
            </div>
            <Button type="submit" disabled={disabled || composer.rate.limited}>
                <Sparkles className="h-4 w-4" />
                <span>
                    {composer.busy
                        ? t.home.submitBusy
                        : mode === "build"
                          ? t.home.submitButton
                          : t.home.modePlan}
                </span>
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
            className="w-full resize-none rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-3.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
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
        <Card className="mt-8 p-5">
            <form onSubmit={handleSubmit} className="space-y-4">
                <AttachmentTray
                    attachments={attachments}
                    onChange={setAttachments}
                    onPendingChange={setHasPending}
                    disabled={disabled}
                >
                    <PromptInput draft={draft} onChange={onChange} disabled={composer.busy} />
                </AttachmentTray>
                {hasPending ? <p role="status">{t.home.attachmentPending}</p> : null}
                <ComposerFeedback composer={composer} />
                <ComposerControls
                    mode={mode}
                    setMode={setMode}
                    composer={composer}
                    disabled={disabled || hasPending || !draft.trim()}
                />
            </form>
        </Card>
    );
}

function ExamplePrompts({ onSelect }: { onSelect: (example: string) => void }) {
    const { t } = useI18n();
    const examples = [t.home.example1, t.home.example2, t.home.example3, t.home.example4];

    return (
        <section className="mt-6">
            <p className="mb-3 text-xs font-medium uppercase tracking-wide text-[var(--text-muted)]">
                {t.home.examplesLabel}
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
                {examples.map((example) => (
                    <button
                        key={example}
                        type="button"
                        onClick={() => onSelect(example)}
                        className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5 text-left text-sm text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                        {example}
                    </button>
                ))}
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
            <main className="mx-auto max-w-3xl px-6 py-16">
                <div className="text-center">
                    <h1
                        data-testid="hero-title"
                        className="text-3xl font-semibold tracking-tight text-[var(--text-primary)]"
                    >
                        {t.home.heroTitle}
                    </h1>
                    <p className="mt-3 text-base text-[var(--text-secondary)]">
                        {t.home.heroSubtitle}
                    </p>
                </div>
                <PromptComposer draft={draft} onChange={setDraft} />
                <ExamplePrompts onSelect={setDraft} />
                <ProjectLibrary onDelivered={noteDelivery} />
            </main>
        </div>
    );
}
