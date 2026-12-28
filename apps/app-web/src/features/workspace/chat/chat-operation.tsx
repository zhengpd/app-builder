import { useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, ChevronDown, Loader2, Pause, Play, Square } from "lucide-react";
import type { OperationDetailResponse } from "@app-builder/contracts";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Card } from "../../../components/ui/card.js";
import { Select } from "../../../components/ui/select.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import type { ChatStep } from "../../../lib/sse-reducer.js";
import {
    getAgentRoleLabel,
    getPhaseLabel,
    getStatusLabel,
    PhaseProgressBar,
    StepRow,
} from "../conversation-cards.js";
import { projectChatPath, useOperationSteps } from "./chat-data.js";
import type { ChatMutation } from "./chat-mutations.js";
import { DeliveryActionLinks } from "./message-cards.js";

const HEARTBEAT_THRESHOLD_SEC = 15;

export function isTerminal(status: OperationDetailResponse["status"]): boolean {
    return status === "succeeded" || status === "failed" || status === "cancelled";
}

function formatDuration(ms: number | null): string | null {
    if (ms === null || ms < 0) return null;
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
}

function useElapsedSeconds(running: boolean, startedAt: number | undefined): number {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (!running || !startedAt) return;
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [running, startedAt]);
    if (!running || !startedAt) return 0;
    return Math.max(0, Math.floor((now - startedAt) / 1000));
}

function LiveStepIcon({ status }: { status: ChatStep["status"] }) {
    if (status === "running") {
        return <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--info)]" />;
    }
    if (status === "failed") {
        return <AlertCircle className="h-3 w-3 shrink-0 text-[var(--danger)]" />;
    }
    if (status === "cancelled") {
        return <Square className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />;
    }
    return <CheckCircle2 className="h-3 w-3 shrink-0 text-[var(--success)]" />;
}

function LiveStepItem({ step }: { step: ChatStep }) {
    const { t } = useI18n();
    const dur = formatDuration(step.durationMs);
    const badgeTone =
        step.status === "running" ? "info" : step.status === "failed" ? "danger" : "neutral";
    return (
        <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <LiveStepIcon status={step.status} />
                <span className="truncate">{step.title}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
                <Badge tone={badgeTone}>{getAgentRoleLabel(step.role, t.workspace)}</Badge>
                {dur ? (
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">{dur}</span>
                ) : null}
            </span>
        </div>
    );
}

function LiveStepsBar({
    steps,
    stepStartedAt,
    operationActive,
}: {
    steps: readonly ChatStep[];
    stepStartedAt: Record<string, number>;
    operationActive: boolean;
}) {
    const { t } = useI18n();
    const activeStep = steps.findLast((step) => step.status === "running");
    const elapsed = useElapsedSeconds(
        operationActive && Boolean(activeStep),
        activeStep ? stepStartedAt[activeStep.id] : undefined,
    );
    if (steps.length === 0) return null;
    return (
        <div
            data-testid="live-steps-bar"
            className="space-y-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-2.5 text-xs"
        >
            {steps.slice(-4).map((step) => (
                <LiveStepItem key={step.id} step={step} />
            ))}
            {elapsed >= HEARTBEAT_THRESHOLD_SEC ? (
                <p
                    role="status"
                    data-testid="long-step-heartbeat"
                    className="text-[11px] text-[var(--text-muted)]"
                >
                    {t.workspace.longStepHeartbeat} {elapsed}s
                </p>
            ) : null}
        </div>
    );
}

function StepDetailsBody({ steps }: { steps: ReturnType<typeof useOperationSteps> }) {
    const { t } = useI18n();
    return (
        <div className="mt-2 space-y-2 border-t border-[var(--border-default)]/70 pt-2">
            {steps.isPending ? (
                <p role="status" className="text-xs text-[var(--text-muted)]">
                    {t.common.loading}
                </p>
            ) : null}
            {steps.isError ? (
                <Button size="xs" variant="secondary" onClick={() => void steps.refetch()}>
                    {t.common.retry}
                </Button>
            ) : null}
            {steps.data?.detailPurged ? (
                <p className="text-xs text-[var(--text-muted)]">{t.workspace.detailPurgedNotice}</p>
            ) : null}
            {steps.data?.steps.map((step) => (
                <div key={step.id} className="space-y-1">
                    <StepRow step={step} />
                    {formatDuration(step.durationMs) ? (
                        <p className="text-[11px] text-[var(--text-muted)]">
                            {formatDuration(step.durationMs)}
                        </p>
                    ) : null}
                </div>
            ))}
            {steps.isSuccess && !steps.data.steps.length ? (
                <p className="text-xs text-[var(--text-muted)]">{t.workspace.noStepsYet}</p>
            ) : null}
        </div>
    );
}

function StepRoleFilter({
    role,
    presentRoles,
    onChange,
}: {
    role: string;
    presentRoles: readonly string[];
    onChange: (next: string) => void;
}) {
    const { t } = useI18n();
    const filterRoles =
        role && !presentRoles.includes(role) ? [...presentRoles, role] : presentRoles;
    if (filterRoles.length === 0) return null;
    const options = [
        { value: "", label: t.workspace.stepsFilterAllRoles },
        ...filterRoles.map((item) => ({
            value: item,
            label: getAgentRoleLabel(item, t.workspace),
        })),
    ];
    return (
        <Select
            ariaLabel={t.workspace.stepsFilterLabel}
            value={role}
            onValueChange={onChange}
            options={options}
            size="xs"
            className="h-6 px-2 text-[11px]"
            popupClassName="min-w-28"
        />
    );
}

export function StepDetails(props: {
    projectId: string;
    operationId: string;
    active: boolean;
    embedded?: boolean;
}) {
    const { projectId, operationId, active, embedded = false } = props;
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    const [role, setRole] = useState("");
    const steps = useOperationSteps(projectId, operationId, open, role || undefined, active);
    const presentRoles: string[] = Array.from(new Set(steps.data?.steps.map((s) => s.role) ?? []));
    const shell = embedded
        ? "border-t border-[var(--border-default)]/80 bg-[var(--bg-canvas)]/60 px-3 py-2"
        : "rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)]/70 px-2.5 py-1.5";
    return (
        <div className={shell}>
            <div className="flex items-center justify-between gap-2">
                <button
                    type="button"
                    data-testid="steps-toggle"
                    aria-expanded={open}
                    onClick={() => setOpen(!open)}
                    className="flex flex-1 items-center justify-between gap-2 py-0.5 text-left text-xs font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] cursor-pointer"
                >
                    <span>{t.workspace.stepsTitle}</span>
                    <ChevronDown
                        className={`h-3.5 w-3.5 text-[var(--text-muted)] transition-transform ${open ? "rotate-180" : ""}`}
                    />
                </button>
                {open ? (
                    <StepRoleFilter role={role} presentRoles={presentRoles} onChange={setRole} />
                ) : null}
            </div>
            {open ? <StepDetailsBody steps={steps} /> : null}
        </div>
    );
}

interface OperationProps {
    projectId: string;
    operation: OperationDetailResponse;
    currentVersionId?: string | null;
    mutation: ChatMutation;
    streamSteps?: readonly ChatStep[];
    stepStartedAt?: Record<string, number>;
    hasDeliveryMessage?: boolean;
    hasDesignCardMessage?: boolean;
    onOperationCreated: (id: string) => void;
    onOpenPreview?: () => void;
    onOpenChanges?: () => void;
    onOpenVersions?: () => void;
    onOpenQuality?: (target?: { candidateId?: string | null }) => void;
}

function OperationControls({
    projectId,
    operation,
    mutation,
}: Pick<OperationProps, "projectId" | "operation" | "mutation">) {
    const { t } = useI18n();
    const path = `${projectChatPath(projectId)}/operations/${encodeURIComponent(operation.id)}`;
    const action = (name: "interrupt" | "stop" | "resume") =>
        void mutation.submit({ path: `${path}/${name}` });
    return (
        <div className="flex flex-wrap items-center gap-1.5">
            <Button
                variant="secondary"
                size="xs"
                data-testid="interrupt-btn"
                disabled={
                    mutation.busy || operation.kind !== "build" || operation.status !== "running"
                }
                onClick={() => action("interrupt")}
            >
                <Pause className="h-3 w-3" />
                <span>{t.workspace.interruptButton}</span>
            </Button>
            <Button
                variant="danger"
                size="xs"
                data-testid="stop-btn"
                disabled={mutation.busy || operation.status === "cancelling"}
                onClick={() => action("stop")}
            >
                <Square className="h-3 w-3" />
                <span>{t.workspace.stopButton}</span>
            </Button>
            {operation.status === "paused" ? (
                <Button
                    variant="secondary"
                    size="xs"
                    disabled={mutation.busy}
                    onClick={() => action("resume")}
                >
                    <Play className="h-3 w-3" />
                    <span>{t.workspace.resumeButton}</span>
                </Button>
            ) : null}
        </div>
    );
}

function OperationFailureCard({ props, onRetry }: { props: OperationProps; onRetry: () => void }) {
    const { t } = useI18n();
    const { operation, mutation } = props;
    const error = operation.errorCode && t.errors[operation.errorCode as keyof typeof t.errors];
    const canShowQuality =
        Boolean(props.onOpenQuality) &&
        operation.kind === "build" &&
        Boolean(operation.latestCandidateId);
    return (
        <Card className="space-y-2 border-red-200/80 p-3">
            <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--text-primary)]">
                <AlertCircle className="h-4 w-4 text-[var(--danger)]" />
                <h3>
                    {operation.errorCode === "LOOP_DETECTED"
                        ? t.workspace.failureCardNoProgressTitle
                        : t.workspace.failureCardTitle}
                </h3>
            </div>
            <div className="space-y-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                {operation.phase ? (
                    <p>
                        {t.workspace.failureCardPhase} ·{" "}
                        {getPhaseLabel(operation.phase, t.workspace)}
                    </p>
                ) : null}
                {error ? <p>{error}</p> : null}
                {props.currentVersionId ? (
                    <p className="text-[var(--text-muted)]">{t.workspace.failureCardKeepVersion}</p>
                ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <Button variant="secondary" size="xs" disabled={mutation.busy} onClick={onRetry}>
                    {t.workspace.failureCardRetry}
                </Button>
                {canShowQuality ? (
                    <Button
                        variant="secondary"
                        size="xs"
                        onClick={() =>
                            props.onOpenQuality?.({ candidateId: operation.latestCandidateId })
                        }
                    >
                        {t.workspace.failureCardQualityEntry}
                    </Button>
                ) : null}
            </div>
        </Card>
    );
}

function OperationResult(props: OperationProps) {
    const { t } = useI18n();
    const { operation, mutation } = props;
    async function retry() {
        const result = await mutation.submit<{ operationId: string }>({
            path: `${projectChatPath(props.projectId)}/operations/${encodeURIComponent(operation.id)}/retry`,
            body: { expectedCurrentVersionId: props.currentVersionId ?? null },
        });
        if (result?.operationId) props.onOperationCreated(result.operationId);
    }
    if (operation.status === "cancelled") {
        return <p className="text-xs text-[var(--text-muted)]">{t.workspace.statusCancelled}</p>;
    }
    if (operation.status === "succeeded") {
        if (props.hasDesignCardMessage) return null;
        if (operation.kind === "plan") {
            return (
                <div className="flex items-center gap-2 rounded-lg border border-emerald-200/80 bg-emerald-50/40 px-3 py-2 text-xs text-[var(--text-primary)]">
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--success)]" />
                    <span>{t.workspace.phasePlanning}</span>
                </div>
            );
        }
        if (props.hasDeliveryMessage) return null;
        return (
            <Card className="space-y-2 border-emerald-200/90 p-3">
                <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--text-primary)]">
                    <CheckCircle2 className="h-4 w-4 text-[var(--success)]" />
                    <h3>{t.workspace.successCardTitle}</h3>
                </div>
                <DeliveryActionLinks actions={props} />
            </Card>
        );
    }
    return <OperationFailureCard props={props} onRetry={() => void retry()} />;
}

function QueuedWaitWarning({ operation }: { operation: OperationDetailResponse }) {
    const { t } = useI18n();
    const isWaiting = operation.status === "queued" || operation.status === "preparing";
    const startedMs = operation.createdAt ? Date.parse(operation.createdAt) : undefined;
    const elapsed = useElapsedSeconds(
        isWaiting,
        Number.isFinite(startedMs) ? startedMs : undefined,
    );
    if (!isWaiting || elapsed < HEARTBEAT_THRESHOLD_SEC) return null;
    return (
        <p
            role="status"
            data-testid="queued-wait-warning"
            className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
        >
            {t.workspace.queuedStalledHint} ({elapsed}s)
        </p>
    );
}

function OperationHeaderStatus({
    operation,
    elapsedSec,
    embedded = false,
}: {
    operation: OperationDetailResponse;
    elapsedSec: number;
    embedded?: boolean;
}) {
    const { t } = useI18n();
    if (operation.status === "failed") return null;
    if (operation.phase) {
        return (
            <PhaseProgressBar
                status={operation.status}
                phase={operation.phase}
                elapsedSec={elapsedSec}
                embedded={embedded}
            />
        );
    }
    return (
        <p
            data-testid="phase-progress"
            className="text-xs font-medium text-[var(--text-secondary)]"
        >
            {getStatusLabel(operation.status, t.workspace)}
        </p>
    );
}

function ActiveExecutionCard({ props, elapsedSec }: { props: OperationProps; elapsedSec: number }) {
    const { operation } = props;
    return (
        <div className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-xs">
            <div className="space-y-2.5 p-3">
                <OperationHeaderStatus operation={operation} elapsedSec={elapsedSec} embedded />
                <QueuedWaitWarning operation={operation} />
                {props.streamSteps?.length ? (
                    <LiveStepsBar
                        steps={props.streamSteps}
                        stepStartedAt={props.stepStartedAt ?? {}}
                        operationActive
                    />
                ) : null}
                <OperationControls {...props} />
            </div>
            {operation.kind !== "restore" ? (
                <StepDetails
                    key={operation.id}
                    operationId={operation.id}
                    projectId={props.projectId}
                    active
                    embedded
                />
            ) : null}
        </div>
    );
}

export function ChatOperation(props: OperationProps) {
    const { t } = useI18n();
    const { operation } = props;
    const active = !isTerminal(operation.status);
    const startedMs = Date.parse(operation.startedAt ?? operation.createdAt ?? "");
    const elapsedSec = useElapsedSeconds(
        active,
        Number.isFinite(startedMs) ? startedMs : undefined,
    );
    if (active) {
        return (
            <div className="space-y-2">
                {operation.kind === "restore" ? (
                    <div
                        role="status"
                        className="flex items-center justify-between gap-2 rounded-lg border border-sky-200 bg-sky-50/70 px-3 py-2 text-xs text-[var(--text-primary)]"
                    >
                        <p>{t.workspace.restoreBannerTitle}</p>
                        {props.onOpenVersions ? (
                            <Button variant="ghost" size="xs" onClick={props.onOpenVersions}>
                                {t.workspace.restoreBannerJump}
                            </Button>
                        ) : null}
                    </div>
                ) : null}
                <ActiveExecutionCard props={props} elapsedSec={elapsedSec} />
            </div>
        );
    }
    return (
        <div className="space-y-2">
            {!(operation.status === "succeeded" && props.hasDesignCardMessage) ? (
                <OperationHeaderStatus operation={operation} elapsedSec={elapsedSec} />
            ) : null}
            <OperationResult {...props} />
            {operation.kind !== "restore" ? (
                <StepDetails
                    key={operation.id}
                    operationId={operation.id}
                    projectId={props.projectId}
                    active={false}
                />
            ) : null}
        </div>
    );
}
