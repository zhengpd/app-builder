import type { QualityReportResponse } from "@app-builder/contracts";
import { useI18n } from "../../../i18n/i18n-context.js";
import { QueryFeedback } from "./query-feedback.js";
import { useWorkspaceQuality, type VersionRef } from "./version-queries.js";

function QualityItems({ report }: { report: QualityReportResponse }) {
    const { t } = useI18n();
    const label = {
        passed: t.versions.qualityPassed,
        failed: t.versions.qualityFailed,
        not_executed: t.versions.qualityNotExecuted,
        inconclusive: t.versions.qualityInconclusive,
    };
    return (
        <ul className="space-y-2">
            {report.items.map((item) => (
                <li
                    key={item.criterionId}
                    className="rounded border border-[var(--border-default)] p-2 text-sm"
                >
                    <strong>{item.description}</strong>
                    <p>
                        {label[item.outcome]} · {item.severity}
                    </p>
                    {item.summary ? <p>{item.summary}</p> : null}
                    {item.evidenceRefs.length ? (
                        <details className="pt-1">
                            <summary className="cursor-pointer">
                                {t.versions.qualityEvidenceLabel}
                            </summary>
                            <ul className="break-all">
                                {item.evidenceRefs.map((ref) => (
                                    <li key={ref}>{ref}</li>
                                ))}
                            </ul>
                        </details>
                    ) : null}
                </li>
            ))}
        </ul>
    );
}

export function QualityPane({ projectId, version }: { projectId: string; version: VersionRef }) {
    const { t } = useI18n();
    const quality = useWorkspaceQuality(projectId, version);
    if (!quality.data)
        return (
            <QueryFeedback
                error={quality.error}
                pending={quality.isPending}
                retry={() => void quality.refetch()}
            />
        );
    const report = quality.data;
    if (!report.verificationRunId)
        return <p className="p-3 text-sm">{t.versions.qualityNoReport}</p>;
    return (
        <section className="space-y-3 p-3 overflow-auto text-sm">
            <h2 className="font-semibold">{t.versions.acceptanceOverviewTitle}</h2>
            <dl className="grid grid-cols-[1fr_auto] gap-x-4">
                <dt>{t.versions.qualityPassed}</dt>
                <dd>{report.passedCount}</dd>
                <dt>{t.versions.qualityFailed}</dt>
                <dd>{report.failedCount}</dd>
                <dt>{t.versions.qualityNotExecuted}</dt>
                <dd>{report.notExecutedCount}</dd>
                <dt>{t.versions.qualityInconclusive}</dt>
                <dd>{report.inconclusiveCount}</dd>
                <dt>{t.versions.qualityImpactLabel}</dt>
                <dd>{report.impactLevel}</dd>
            </dl>
            <QualityItems report={report} />
        </section>
    );
}
