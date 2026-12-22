import { useEffect, useState } from "react";
import { agentRoles, type OperationDetailResponse } from "@app-builder/contracts";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Card } from "../../../components/ui/card.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import type { ChatStep } from "../../../lib/sse-reducer.js";
import { getPhaseLabel, getStatusLabel, PhaseProgressBar, StepRow } from "../conversation-cards.js";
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
            className="space-y-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-2 text-xs"
        >
            {steps.slice(-4).map((step) => {
                const dur = formatDuration(step.durationMs);
                return (
                    <div key={step.id} className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium">{step.title}</span>
                        <span className="flex shrink-0 items-center gap-1.5">
                            <Badge tone={step.status === "running" ? "info" : "neutral"}>
                                {step.role}
                            </Badge>
                            {dur ? <span className="font-mono text-[11px]">{dur}</span> : null}
                        </span>
                    </div>
                );
            })}
            {elapsed >= HEARTBEAT_THRESHOLD_SEC ? (
                <p
                    role="status"
                    data-testid="long-step-heartbeat"
                    className="text-[var(--text-muted)]"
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
        <div className="mt-2 space-y-2">
            {steps.isPending ? <p role="status">{t.common.loading}</p> : null}
            {steps.isError ? (
                <Button onClick={() => void steps.refetch()}>{t.common.retry}</Button>
            ) : null}
            {steps.data?.detailPurged ? <p>{t.workspace.detailPurgedNotice}</p> : null}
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

function StepDetails({ projectId, operationId }: { projectId: string; operationId: string }) {
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    const [role, setRole] = useState("");
    const steps = useOperationSteps(projectId, operationId, open, role || undefined);
    return (
        <div className="rounded-lg border border-[var(--border-default)] p-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                    variant="ghost"
                    data-testid="steps-toggle"
                    aria-expanded={open}
                    onClick={() => setOpen(!open)}
                >
                    {t.workspace.stepsTitle}
                </Button>
                {open ? (
                    <select
                        aria-label={t.workspace.stepsFilterLabel}
                        value={role}
                        onChange={(event) => setRole(event.target.value)}
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-xs"
                    >
                        <option value="">{t.workspace.stepsFilterAllRoles}</option>
                        {agentRoles.map((item) => (
                            <option key={item} value={item}>
                                {item}
                            </option>
                        ))}
                    </select>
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
    onOperationCreated: (id: string) => void;
    onOpenPreview?: () => void;
    onOpenChanges?: () => void;
    onOpenVersions?: () => void;
    onOpenQuality?: () => void;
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
        <div className="flex flex-wrap gap-2">
            <Button
                variant="secondary"
                data-testid="interrupt-btn"
                disabled={
                    mutation.busy || operation.kind !== "build" || operation.status !== "running"
                }
                onClick={() => action("interrupt")}
            >
                {t.workspace.interruptButton}
            </Button>
            <Button
                variant="danger"
                data-testid="stop-btn"
                disabled={mutation.busy || operation.status === "cancelling"}
                onClick={() => action("stop")}
            >
                {t.workspace.stopButton}
            </Button>
            {operation.status === "paused" ? (
                <Button
                    variant="secondary"
                    disabled={mutation.busy}
                    onClick={() => action("resume")}
                >
                    {t.workspace.resumeButton}
                </Button>
            ) : null}
        </div>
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
    if (operation.status === "cancelled") return <p>{t.workspace.statusCancelled}</p>;
    if (operation.status === "succeeded") {
        if (operation.kind === "plan") return <p>{t.workspace.phasePlanning}</p>;
        return (
            <Card className="space-y-2 border-emerald-200 p-3">
                <h3 className="text-sm font-semibold">{t.workspace.successCardTitle}</h3>
                <DeliveryActionLinks actions={props} />
            </Card>
        );
    }
    const error = operation.errorCode && t.errors[operation.errorCode as keyof typeof t.errors];
    return (
        <Card className="space-y-2 p-3">
            <h3 className="font-semibold">{t.workspace.failureCardTitle}</h3>
            {operation.phase ? (
                <p>
                    {t.workspace.failureCardPhase} · {getPhaseLabel(operation.phase, t.workspace)}
                </p>
            ) : null}
            {error ? <p>{error}</p> : null}
            <p>{t.workspace.failureCardKeepVersion}</p>
            <div className="flex flex-wrap gap-2">
                <Button variant="secondary" disabled={mutation.busy} onClick={() => void retry()}>
                    {t.workspace.failureCardRetry}
                </Button>
                {props.onOpenQuality ? (
                    <Button variant="ghost" onClick={props.onOpenQuality}>
                        {t.workspace.failureCardQualityEntry}
                    </Button>
                ) : null}
            </div>
        </Card>
    );
}

export function ChatOperation(props: OperationProps) {
    const { t } = useI18n();
    const { operation } = props;
    const active = !isTerminal(operation.status);
    return (
        <div className="space-y-2">
            {operation.kind === "restore" && active ? (
                <div role="status" className="text-sm">
                    <p>{t.workspace.restoreBannerTitle}</p>
                    {props.onOpenVersions ? (
                        <Button variant="ghost" onClick={props.onOpenVersions}>
                            {t.workspace.restoreBannerJump}
                        </Button>
                    ) : null}
                </div>
            ) : null}
            {operation.phase ? (
                <PhaseProgressBar status={operation.status} phase={operation.phase} />
            ) : (
                <p data-testid="phase-progress">{getStatusLabel(operation.status, t.workspace)}</p>
            )}
            {props.streamSteps?.length ? (
                <LiveStepsBar
                    steps={props.streamSteps}
                    stepStartedAt={props.stepStartedAt ?? {}}
                    operationActive={active}
                />
            ) : null}
            {active ? <OperationControls {...props} /> : <OperationResult {...props} />}
            {operation.kind !== "restore" ? (
                <StepDetails
                    key={operation.id}
                    operationId={operation.id}
                    projectId={props.projectId}
                />
            ) : null}
        </div>
    );
}
