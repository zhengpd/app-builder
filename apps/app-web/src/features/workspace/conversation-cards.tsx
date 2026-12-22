import { useState } from "react";
import {
    AlertTriangle,
    CheckCircle2,
    ChevronDown,
    ChevronRight,
    Loader2,
    RefreshCw,
    ShieldAlert,
} from "lucide-react";
import type { OperationPhase, OperationStatus } from "@app-builder/contracts";
import { useI18n } from "../../i18n/i18n-context.js";
import type { TranslationBundle } from "../../i18n/index.js";
import { Badge, type BadgeTone } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { Card } from "../../components/ui/card.js";
import type {
    ToolCallStatus,
    WorkspaceInteraction,
    WorkspaceStep,
} from "./types/workspace-model.js";

const PRIMARY_PHASES: readonly OperationPhase[] = [
    "analyzing",
    "planning",
    "implementing",
    "verifying",
    "delivering",
];

function resolvePhaseStageIndex(phase: OperationPhase): number {
    if (phase === "analyzing") return 0;
    if (phase === "planning" || phase === "designing") return 1;
    if (phase === "implementing" || phase === "building") return 2;
    if (phase === "verifying" || phase === "repairing") return 3;
    return 4;
}

export function getStatusLabel(status: OperationStatus, t: TranslationBundle["workspace"]): string {
    const map: Record<OperationStatus, string> = {
        queued: t.statusQueued,
        preparing: t.statusPreparing,
        running: t.statusRunning,
        waiting_for_user: t.statusWaitingForUser,
        pausing: t.statusPausing,
        paused: t.statusPaused,
        cancelling: t.statusCancelling,
        cancelled: t.statusCancelled,
        succeeded: t.statusSucceeded,
        failed: t.statusFailed,
    };
    return map[status];
}

export function getPhaseLabel(phase: OperationPhase, t: TranslationBundle["workspace"]): string {
    const map: Record<OperationPhase, string> = {
        analyzing: t.phaseAnalyzing,
        planning: t.phasePlanning,
        designing: t.phaseDesigning,
        implementing: t.phaseImplementing,
        building: t.phaseBuilding,
        verifying: t.phaseVerifying,
        repairing: t.phaseRepairing,
        delivering: t.phaseDelivering,
    };
    return map[phase];
}

export function getAgentRoleLabel(role: string, t: TranslationBundle["workspace"]): string {
    const map: Record<string, string> = {
        product_manager: t.roleProductManager,
        architect: t.roleArchitect,
        designer: t.roleDesigner,
        engineer: t.roleEngineer,
        qa_engineer: t.roleQaEngineer,
    };
    return map[role] ?? role;
}

function getToolStatusMeta(
    status: ToolCallStatus,
    t: TranslationBundle["workspace"],
): { label: string; tone: BadgeTone } {
    const map: Record<ToolCallStatus, { label: string; tone: BadgeTone }> = {
        pending: { label: t.toolStatusPending, tone: "neutral" },
        running: { label: t.toolStatusRunning, tone: "info" },
        succeeded: { label: t.toolStatusSucceeded, tone: "success" },
        failed: { label: t.toolStatusFailed, tone: "danger" },
        cancelled: { label: t.toolStatusCancelled, tone: "neutral" },
        unknown: { label: t.toolStatusUnknown, tone: "warning" },
    };
    return map[status];
}

function phaseStatusTone(status: OperationStatus): BadgeTone {
    if (status === "failed") return "danger";
    if (status === "paused" || status === "waiting_for_user") return "warning";
    if (status === "succeeded") return "success";
    return "info";
}

export function PhaseProgressBar(props: {
    status: OperationStatus;
    phase: OperationPhase;
    elapsedSec?: number;
    embedded?: boolean;
}) {
    const { status, phase, elapsedSec, embedded = false } = props;
    const { t } = useI18n();
    const activeIdx = resolvePhaseStageIndex(phase);
    const isRunning = status === "running" || status === "preparing" || status === "queued";
    const isRepairing = phase === "repairing";
    const shell = embedded
        ? "space-y-2"
        : "space-y-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 shadow-xs";
    return (
        <div data-testid="phase-progress" className={shell}>
            <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
                    {isRunning ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
                    ) : status === "succeeded" ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
                    ) : null}
                    <span className="truncate">{getPhaseLabel(phase, t.workspace)}</span>
                    {isRunning && elapsedSec !== undefined && elapsedSec > 0 ? (
                        <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
                            {elapsedSec}s
                        </span>
                    ) : null}
                </span>
                <Badge tone={phaseStatusTone(status)} data-testid="operation-status-badge">
                    {getStatusLabel(status, t.workspace)}
                </Badge>
            </div>
            <div className="grid grid-cols-5 gap-1.5" aria-label={t.workspace.conversationTitle}>
                {PRIMARY_PHASES.map((item, idx) => {
                    const color =
                        status === "succeeded" || idx < activeIdx
                            ? "bg-[var(--success)]"
                            : idx === activeIdx
                              ? `${isRepairing ? "bg-[var(--warning)]" : "bg-[var(--accent)]"} ${isRunning ? "animate-pulse" : ""}`
                              : "bg-[var(--border-default)]";
                    return (
                        <div key={item} className={`h-1 rounded-full transition-colors ${color}`} />
                    );
                })}
            </div>
        </div>
    );
}

function formatToolDuration(ms: number | null): string | null {
    if (ms === null || ms < 0) return null;
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
}

function ToolCallRow({
    tool,
    t,
}: {
    tool: WorkspaceStep["toolCalls"][number];
    t: TranslationBundle["workspace"];
}) {
    const meta = getToolStatusMeta(tool.status, t);
    const dur = formatToolDuration(tool.durationMs);
    const summary = tool.summary.trim();
    const isFailed = tool.status === "failed";
    return (
        <div className="space-y-1">
            <div className="flex items-start justify-between gap-2 text-xs">
                <span className="min-w-0 break-words text-[var(--text-secondary)]">
                    <code className="font-mono text-[11px] text-[var(--text-primary)]">
                        {tool.toolName}
                    </code>
                    {!isFailed && summary ? ` · ${summary}` : null}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                    {dur ? (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                            {dur}
                        </span>
                    ) : null}
                    <Badge tone={meta.tone}>{meta.label}</Badge>
                </span>
            </div>
            {isFailed && summary ? (
                <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-md border border-red-200/80 bg-red-50/50 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-[var(--danger)]">
                    {summary}
                </pre>
            ) : null}
        </div>
    );
}

export function StepRow({ step }: { step: WorkspaceStep }) {
    const { t } = useI18n();
    return (
        <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-[var(--text-primary)]">{step.title}</span>
                <span className="text-[11px] text-[var(--text-muted)]">
                    {getAgentRoleLabel(step.role, t.workspace)}
                </span>
            </div>
            <div className="space-y-1.5 border-l-2 border-[var(--border-default)] pl-2">
                {step.toolCalls.map((tool) => (
                    <ToolCallRow key={tool.id} tool={tool} t={t.workspace} />
                ))}
            </div>
        </div>
    );
}

export function StepTraceAccordion({
    steps,
    detailPurged,
}: {
    steps: WorkspaceStep[];
    detailPurged: boolean;
}) {
    const { t } = useI18n();
    const [expanded, setExpanded] = useState(false);

    return (
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)]">
            <button
                type="button"
                data-testid="steps-toggle"
                onClick={() => setExpanded((prev) => !prev)}
                className="flex w-full items-center justify-between px-3 py-2.5 text-left text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] rounded-xl cursor-pointer"
            >
                <span className="flex items-center gap-1.5">
                    {expanded ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    <span>{t.workspace.stepsTitle}</span>
                </span>
                <span className="text-[var(--text-muted)]">
                    {expanded ? t.workspace.stepsCollapse : t.workspace.stepsExpand}
                </span>
            </button>
            {expanded ? (
                <div className="border-t border-[var(--border-default)] px-3 py-2.5 space-y-2.5">
                    {detailPurged ? (
                        <p
                            data-testid="detail-purged-notice"
                            className="rounded-lg bg-[var(--bg-subtle)] p-2.5 text-xs text-[var(--text-secondary)]"
                        >
                            {t.workspace.detailPurgedNotice}
                        </p>
                    ) : steps.length === 0 ? (
                        <p className="text-xs text-[var(--text-muted)]">{t.workspace.noStepsYet}</p>
                    ) : (
                        steps.map((step) => <StepRow key={step.id} step={step} />)
                    )}
                </div>
            ) : null}
        </div>
    );
}

function getHitlTitle(
    interaction: WorkspaceInteraction,
    t: TranslationBundle["workspace"],
): string {
    if (interaction.status === "expired") return t.hitlExpiredTitle;
    if (interaction.kind === "delivery_confirmation") return t.hitlDeliveryTitle;
    if (interaction.kind === "scope_change_confirmation") return t.hitlScopeChangeTitle;
    return t.hitlPlanApprovalTitle;
}

interface HitlCardProps {
    interaction: WorkspaceInteraction;
    onApprove: () => void;
    onReject: () => void;
    onRevalidate: () => void;
    onModifyPlan: () => void;
}

function HitlActionButtons(props: HitlCardProps) {
    const { t } = useI18n();
    if (props.interaction.status === "expired") {
        return (
            <Button
                variant="primary"
                data-testid="hitl-revalidate-btn"
                onClick={props.onRevalidate}
                className="px-3 py-1.5 text-xs"
            >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t.workspace.hitlRevalidateButton}</span>
            </Button>
        );
    }
    return (
        <>
            <Button
                variant="primary"
                data-testid="hitl-approve-btn"
                onClick={props.onApprove}
                className="px-3 py-1.5 text-xs"
            >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>{t.workspace.hitlApproveButton}</span>
            </Button>
            {props.interaction.kind === "plan_approval" ? (
                <Button
                    variant="secondary"
                    onClick={props.onModifyPlan}
                    className="px-3 py-1.5 text-xs"
                >
                    {t.workspace.hitlModifyPlanButton}
                </Button>
            ) : null}
            <Button variant="ghost" onClick={props.onReject} className="px-3 py-1.5 text-xs">
                {t.workspace.hitlRejectButton}
            </Button>
        </>
    );
}

export function HitlApprovalCard(props: HitlCardProps) {
    const { t } = useI18n();
    const { interaction } = props;
    const isExpired = interaction.status === "expired";
    const isResolved = interaction.status === "answered" || interaction.status === "rejected";
    const tone: BadgeTone = isExpired ? "danger" : isResolved ? "success" : "warning";
    const label = isExpired
        ? t.workspace.hitlExpiredBadge
        : isResolved
          ? t.workspace.hitlResolvedBadge
          : t.workspace.hitlPendingBadge;

    return (
        <Card data-testid="hitl-card" className="p-3.5 space-y-2.5 border-amber-200 bg-amber-50/40">
            <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    {isExpired ? (
                        <ShieldAlert className="h-4 w-4 text-[var(--danger)] shrink-0" />
                    ) : (
                        <AlertTriangle className="h-4 w-4 text-[var(--warning)] shrink-0" />
                    )}
                    <span>{getHitlTitle(interaction, t.workspace)}</span>
                </div>
                <Badge tone={tone}>{label}</Badge>
            </div>
            <p className="text-xs text-[var(--text-secondary)]">{interaction.summary}</p>
            <ul className="list-disc pl-4 space-y-1 text-xs text-[var(--text-secondary)]">
                {interaction.bullets.map((bullet) => (
                    <li key={bullet}>{bullet}</li>
                ))}
            </ul>
            {!isResolved ? (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                    <HitlActionButtons {...props} />
                </div>
            ) : null}
        </Card>
    );
}
