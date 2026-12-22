import { AlertCircle, CheckCircle2, HelpCircle, MinusCircle } from "lucide-react";
import type { QualityReportResponse } from "@app-builder/contracts";
import { Badge, type BadgeTone } from "../../../components/ui/badge.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import type { TranslationBundle } from "../../../i18n/index.js";
import { QueryFeedback } from "./query-feedback.js";
import { useWorkspaceQuality, type VersionRef } from "./version-queries.js";

function impactMeta(
    level: QualityReportResponse["impactLevel"],
    t: TranslationBundle["versions"],
): { label: string; tone: BadgeTone } {
    if (level === "low") return { label: t.qualityImpactLow, tone: "success" };
    if (level === "high") return { label: t.qualityImpactHigh, tone: "danger" };
    if (level === "unknown") return { label: t.qualityImpactUnknown, tone: "warning" };
    return { label: t.qualityImpactUnassessed, tone: "neutral" };
}

function severityLabel(severity: string, t: TranslationBundle["versions"]): string {
    if (severity === "blocking") return t.qualitySeverityBlocking;
    if (severity === "warning") return t.qualitySeverityWarning;
    return t.qualitySeverityInfo;
}

function outcomeMeta(
    outcome: QualityReportResponse["items"][number]["outcome"],
    t: TranslationBundle["versions"],
): { label: string; tone: BadgeTone } {
    if (outcome === "passed") return { label: t.qualityPassed, tone: "success" };
    if (outcome === "failed") return { label: t.qualityFailed, tone: "danger" };
    if (outcome === "inconclusive") return { label: t.qualityInconclusive, tone: "warning" };
    return { label: t.qualityNotExecuted, tone: "neutral" };
}

function OutcomeIcon({ outcome }: { outcome: QualityReportResponse["items"][number]["outcome"] }) {
    if (outcome === "passed") {
        return <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--success)]" />;
    }
    if (outcome === "failed") {
        return <AlertCircle className="h-4 w-4 shrink-0 text-[var(--danger)]" />;
    }
    if (outcome === "inconclusive") {
        return <HelpCircle className="h-4 w-4 shrink-0 text-[var(--warning)]" />;
    }
    return <MinusCircle className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />;
}

function QualityMetricGrid({ report }: { report: QualityReportResponse }) {
    const { t } = useI18n();
    const metrics = [
        {
            label: t.versions.qualityPassed,
            value: report.passedCount,
            tone: "text-[var(--success)]",
        },
        {
            label: t.versions.qualityFailed,
            value: report.failedCount,
            tone: report.failedCount > 0 ? "text-[var(--danger)]" : "text-[var(--text-primary)]",
        },
        {
            label: t.versions.qualityNotExecuted,
            value: report.notExecutedCount,
            tone: "text-[var(--text-secondary)]",
        },
        {
            label: t.versions.qualityInconclusive,
            value: report.inconclusiveCount,
            tone:
                report.inconclusiveCount > 0
                    ? "text-[var(--warning)]"
                    : "text-[var(--text-secondary)]",
        },
    ];
    return (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {metrics.map((metric) => (
                <div
                    key={metric.label}
                    className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2"
                >
                    <p className="text-[11px] text-[var(--text-muted)]">{metric.label}</p>
                    <p className={`mt-0.5 font-mono text-lg font-semibold ${metric.tone}`}>
                        {metric.value}
                    </p>
                </div>
            ))}
        </div>
    );
}

function QualityItemSummary({ summary, failed }: { summary: string; failed: boolean }) {
    const isMultiline = summary.includes("\n") || summary.length > 120;
    if (!failed && !isMultiline) {
        return <p className="text-xs leading-relaxed text-[var(--text-secondary)]">{summary}</p>;
    }
    const tone = failed
        ? "border-red-200/80 bg-[var(--bg-surface)] text-[var(--danger)]"
        : "border-[var(--border-default)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]";
    return (
        <pre
            className={`max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg border px-2.5 py-2 font-mono text-[11px] leading-relaxed ${tone}`}
        >
            {summary}
        </pre>
    );
}

function QualityItemCard({ item }: { item: QualityReportResponse["items"][number] }) {
    const { t } = useI18n();
    const meta = outcomeMeta(item.outcome, t.versions);
    const isFailed = item.outcome === "failed";
    const borderClass = isFailed
        ? "border-red-200/80 bg-red-50/30"
        : "border-[var(--border-default)] bg-[var(--bg-surface)]";
    return (
        <li className={`space-y-2 rounded-xl border p-3 ${borderClass}`}>
            <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                    <OutcomeIcon outcome={item.outcome} />
                    <span className="text-[13px] font-medium text-[var(--text-primary)]">
                        {item.description}
                    </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                    <Badge tone={meta.tone}>{meta.label}</Badge>
                    <Badge tone="neutral">{severityLabel(item.severity, t.versions)}</Badge>
                </div>
            </div>
            {item.summary ? <QualityItemSummary summary={item.summary} failed={isFailed} /> : null}
            {item.evidenceRefs.length ? (
                <details className="pt-0.5 text-xs">
                    <summary className="cursor-pointer select-none font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                        {t.versions.qualityEvidenceLabel} ({item.evidenceRefs.length})
                    </summary>
                    <ul className="mt-1 space-y-0.5 break-all font-mono text-[11px] text-[var(--text-muted)]">
                        {item.evidenceRefs.map((ref) => (
                            <li key={ref}>{ref}</li>
                        ))}
                    </ul>
                </details>
            ) : null}
        </li>
    );
}

export function QualityPane({ projectId, version }: { projectId: string; version: VersionRef }) {
    const { t } = useI18n();
    const quality = useWorkspaceQuality(projectId, version);
    if (!quality.data) {
        return (
            <QueryFeedback
                error={quality.error}
                pending={quality.isPending}
                retry={() => void quality.refetch()}
            />
        );
    }
    const report = quality.data;
    if (!report.verificationRunId) {
        return (
            <div className="flex h-full items-center justify-center p-6 text-center">
                <div className="max-w-xs space-y-1">
                    <p className="text-sm font-medium text-[var(--text-primary)]">
                        {t.versions.qualityNoReport}
                    </p>
                    <p className="text-xs text-[var(--text-muted)]">
                        {t.versions.qualityEmptyBody}
                    </p>
                </div>
            </div>
        );
    }
    const impact = impactMeta(report.impactLevel, t.versions);
    return (
        <section className="space-y-4 overflow-auto p-4 text-sm">
            <div className="flex items-center justify-between gap-2">
                <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">
                    {t.versions.acceptanceOverviewTitle}
                </h2>
                <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                    <span>{t.versions.qualityImpactLabel}</span>
                    <Badge tone={impact.tone}>{impact.label}</Badge>
                </div>
            </div>
            <QualityMetricGrid report={report} />
            <ul className="space-y-2.5">
                {report.items.map((item) => (
                    <QualityItemCard key={item.criterionId} item={item} />
                ))}
            </ul>
        </section>
    );
}
