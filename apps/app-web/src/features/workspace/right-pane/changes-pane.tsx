import { useState } from "react";
import type { VersionSummaryDto } from "@app-builder/contracts";
import { Select } from "../../../components/ui/select.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { QueryFeedback } from "./query-feedback.js";
import { useWorkspaceDiff, type VersionRef } from "./version-queries.js";

interface ChangesPaneProps {
    projectId: string;
    versions: VersionSummaryDto[];
    currentVersionId: string | null;
    initialTarget: VersionRef;
    candidateId?: string | null;
}

function VersionSelect({
    label,
    value,
    onChange,
    versions,
    extraOption,
}: {
    label: string;
    value: string;
    onChange: (value: string) => void;
    versions: VersionSummaryDto[];
    extraOption?: { value: string; label: string };
}) {
    const options = [
        ...(extraOption ? [extraOption] : []),
        ...versions.map((v) => ({ value: v.id, label: `V${v.versionNumber}` })),
    ];
    return (
        <div className="grid gap-1 text-xs">
            <span className="font-medium text-[var(--text-secondary)]">{label}</span>
            <Select
                ariaLabel={label}
                value={value}
                onValueChange={onChange}
                options={options}
                size="xs"
                className="min-w-32"
            />
        </div>
    );
}

function DiffSelectors({
    versions,
    baseId,
    target,
    candidateId,
    onBaseChange,
    onTargetChange,
}: {
    versions: VersionSummaryDto[];
    baseId: string;
    target: VersionRef;
    candidateId?: string | null;
    onBaseChange: (id: string) => void;
    onTargetChange: (ref: VersionRef) => void;
}) {
    const { t } = useI18n();
    return (
        <div className="flex flex-wrap gap-3">
            <VersionSelect
                label={t.versions.diffBaseLabel}
                value={baseId}
                onChange={onBaseChange}
                versions={versions}
                extraOption={{ value: "", label: t.versions.diffBaselineEmpty }}
            />
            <VersionSelect
                label={t.versions.diffTargetLabel}
                value={target.kind === "candidate" ? "candidate" : target.id}
                onChange={(val) =>
                    onTargetChange(
                        val === "candidate"
                            ? { kind: "candidate", id: candidateId ?? "" }
                            : { kind: "version", id: val },
                    )
                }
                versions={versions}
                extraOption={
                    candidateId
                        ? { value: "candidate", label: t.versions.candidateBadge }
                        : undefined
                }
            />
        </div>
    );
}

export function ChangesPane(props: ChangesPaneProps) {
    const { t } = useI18n();
    const [selection, setSelection] = useState<VersionRef | null>(null);
    const [base, setBase] = useState<string | null>(null);
    const selected = selection ?? props.initialTarget;
    const target =
        selected.kind === "candidate" && selected.id !== props.candidateId
            ? props.initialTarget
            : selected;
    const targetVersion = props.versions.find((version) => version.id === target.id);
    const baseId =
        base ??
        (target.kind === "candidate"
            ? (props.currentVersionId ?? "")
            : (targetVersion?.baseVersionId ?? ""));
    return (
        <section className="space-y-3 p-3 overflow-auto">
            <DiffSelectors
                versions={props.versions}
                baseId={baseId}
                target={target}
                candidateId={props.candidateId}
                onBaseChange={setBase}
                onTargetChange={(ref) => {
                    setSelection(ref);
                    setBase(null);
                }}
            />
            {targetVersion?.summary ? (
                <p className="text-sm">
                    {t.versions.diffSummaryLabel} · {targetVersion.summary}
                </p>
            ) : null}
            <FileDiff projectId={props.projectId} baseId={baseId} target={target} />
        </section>
    );
}

function FileDiff({
    projectId,
    baseId,
    target,
}: {
    projectId: string;
    baseId: string;
    target: VersionRef;
}) {
    const { t } = useI18n();
    const diff = useWorkspaceDiff(projectId, baseId, target);
    if (!diff.data) {
        return (
            <QueryFeedback
                error={diff.error}
                pending={diff.isPending}
                retry={() => void diff.refetch()}
            />
        );
    }
    const { files, addedCount, modifiedCount, deletedCount } = diff.data;
    if (files.length === 0) return <p className="text-sm">{t.versions.diffNoChanges}</p>;
    return (
        <div className="space-y-2">
            <p aria-label={t.versions.filesCountLabel} className="text-sm">
                +{addedCount} ~{modifiedCount} −{deletedCount}
            </p>
            {files.map((file) => (
                <details key={file.path} className="rounded border border-[var(--border-default)]">
                    <summary className="cursor-pointer break-all p-2 text-sm">
                        {file.path} ({file.changeType})
                    </summary>
                    {file.patch ? (
                        <pre className="overflow-auto p-2 text-xs">{file.patch}</pre>
                    ) : null}
                </details>
            ))}
        </div>
    );
}
