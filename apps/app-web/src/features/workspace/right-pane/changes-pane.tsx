import { useState } from "react";
import type { VersionSummaryDto } from "@app-builder/contracts";
import { Badge, type BadgeTone } from "../../../components/ui/badge.js";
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

function changeTypeTone(changeType: string): BadgeTone {
    if (changeType === "added") return "success";
    if (changeType === "deleted") return "danger";
    return "warning";
}

function diffLineClass(line: string): string {
    if (line.startsWith("+") && !line.startsWith("+++")) {
        return "bg-emerald-50/80 text-emerald-900";
    }
    if (line.startsWith("-") && !line.startsWith("---")) {
        return "bg-red-50/80 text-red-900";
    }
    if (line.startsWith("@@")) {
        return "bg-sky-50/80 text-sky-800";
    }
    return "text-[var(--text-secondary)]";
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

function PatchViewer({ patch }: { patch: string }) {
    return (
        <pre className="max-h-96 overflow-auto border-t border-[var(--border-default)] bg-[var(--bg-canvas)] py-1.5 font-mono text-[11px] leading-relaxed">
            {patch.split("\n").map((line, idx) => (
                <div key={idx} className={`px-3 ${diffLineClass(line)}`}>
                    {line || " "}
                </div>
            ))}
        </pre>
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
    if (files.length === 0) {
        return <p className="text-xs text-[var(--text-muted)]">{t.versions.diffNoChanges}</p>;
    }
    return (
        <div className="space-y-2.5">
            <div aria-label={t.versions.filesCountLabel} className="flex flex-wrap gap-1.5">
                <Badge tone="success">+{addedCount}</Badge>
                <Badge tone="warning">~{modifiedCount}</Badge>
                <Badge tone="danger">−{deletedCount}</Badge>
            </div>
            {files.map((file) => (
                <details
                    key={file.path}
                    className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]"
                >
                    <summary className="flex cursor-pointer select-none items-center justify-between gap-2 px-3 py-2 text-xs hover:bg-[var(--bg-subtle)]/60">
                        <span className="truncate font-mono text-[var(--text-primary)]">
                            {file.path}
                        </span>
                        <Badge tone={changeTypeTone(file.changeType)} className="shrink-0">
                            {file.changeType}
                        </Badge>
                    </summary>
                    {file.patch ? <PatchViewer patch={file.patch} /> : null}
                </details>
            ))}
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
        <section className="space-y-4 overflow-auto p-4 text-sm">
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
                <div className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-secondary)]">
                    <span className="font-medium text-[var(--text-primary)]">
                        {t.versions.diffSummaryLabel}
                    </span>
                    <span className="mx-1.5 text-[var(--text-muted)]">·</span>
                    <span>{targetVersion.summary}</span>
                </div>
            ) : null}
            <FileDiff projectId={props.projectId} baseId={baseId} target={target} />
        </section>
    );
}
