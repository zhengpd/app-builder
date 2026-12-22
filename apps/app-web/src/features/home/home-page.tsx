import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { Globe, KeyRound, Sparkles } from "lucide-react";
import { useI18n } from "../../i18n/i18n-context.js";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { Card } from "../../components/ui/card.js";

function TopNav() {
    const { t, toggleLocale } = useI18n();

    return (
        <header className="border-b border-[var(--border-default)] bg-[var(--bg-surface)]">
            <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-3">
                <div className="flex items-center gap-3">
                    <span className="text-base font-semibold text-[var(--text-primary)]">
                        {t.common.appName}
                    </span>
                    <Badge tone="accent">{t.common.anonymousWorkspace}</Badge>
                </div>
                <div className="flex items-center gap-2">
                    <Link
                        to="/recover"
                        className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                    >
                        <KeyRound className="h-4 w-4" />
                        <span>{t.common.recoveryCode}</span>
                    </Link>
                    <Button
                        variant="secondary"
                        data-testid="locale-toggle"
                        onClick={toggleLocale}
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

function PromptComposer({ draft, onChange }: { draft: string; onChange: (value: string) => void }) {
    const { t } = useI18n();

    function handleSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
    }

    return (
        <Card className="mt-8 p-5">
            <form onSubmit={handleSubmit} className="space-y-4">
                <textarea
                    data-testid="prompt-input"
                    value={draft}
                    onChange={(event) => onChange(event.target.value)}
                    placeholder={t.home.promptPlaceholder}
                    rows={4}
                    className="w-full resize-none rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-3.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                />
                <div className="flex items-center justify-end">
                    <Button type="submit" disabled={draft.trim().length === 0}>
                        <Sparkles className="h-4 w-4" />
                        <span>{t.home.submitButton}</span>
                    </Button>
                </div>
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

    return (
        <div className="min-h-screen bg-[var(--bg-canvas)]">
            <TopNav />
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
            </main>
        </div>
    );
}
