import type { FormEvent } from "react";
import { Pause, Play, Send, Square, X } from "lucide-react";
import type {
    InstructionDeliveryMode,
    OperationPhase,
    OperationStatus,
} from "@app-builder/contracts";
import { useI18n } from "../../i18n/i18n-context.js";
import { Button } from "../../components/ui/button.js";
import { HitlApprovalCard, PhaseProgressBar, StepTraceAccordion } from "./conversation-cards.js";
import type {
    VisualEditLocator,
    WorkspaceInteraction,
    WorkspaceMessage,
    WorkspaceStep,
} from "./types/workspace-model.js";

function DeliveryModeToggle({
    deliveryMode,
    onChange,
}: {
    deliveryMode: InstructionDeliveryMode;
    onChange: (mode: InstructionDeliveryMode) => void;
}) {
    const { t } = useI18n();
    const btnCls = (active: boolean) =>
        `rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
            active
                ? "bg-[var(--bg-surface)] text-[var(--accent)] shadow-xs"
                : "text-[var(--text-secondary)]"
        }`;

    return (
        <div
            role="group"
            aria-label={t.workspace.deliveryModeLabel}
            className="inline-flex rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] p-0.5"
        >
            <button
                type="button"
                data-testid="mode-steer"
                aria-pressed={deliveryMode === "steer"}
                onClick={() => onChange("steer")}
                title={t.workspace.steerModeHint}
                className={btnCls(deliveryMode === "steer")}
            >
                {t.workspace.steerMode}
            </button>
            <button
                type="button"
                data-testid="mode-append"
                aria-pressed={deliveryMode === "append_at_safe_point"}
                onClick={() => onChange("append_at_safe_point")}
                title={t.workspace.appendModeHint}
                className={btnCls(deliveryMode === "append_at_safe_point")}
            >
                {t.workspace.appendMode}
            </button>
        </div>
    );
}

function RunningControlsBar(props: {
    status: OperationStatus;
    deliveryMode: InstructionDeliveryMode;
    onDeliveryModeChange: (mode: InstructionDeliveryMode) => void;
    onInterrupt: () => void;
    onStop: () => void;
}) {
    const { t } = useI18n();
    const isRunning = props.status === "running" || props.status === "pausing";
    const canStop = props.status !== "cancelled" && props.status !== "succeeded";

    return (
        <div className="flex items-center justify-between gap-2">
            <DeliveryModeToggle
                deliveryMode={props.deliveryMode}
                onChange={props.onDeliveryModeChange}
            />
            <div className="flex items-center gap-1.5">
                <Button
                    variant="secondary"
                    data-testid="interrupt-btn"
                    onClick={props.onInterrupt}
                    disabled={!isRunning}
                    className="px-2.5 py-1 text-xs"
                >
                    <Pause className="h-3.5 w-3.5" />
                    <span>{t.workspace.interruptButton}</span>
                </Button>
                <Button
                    variant="danger"
                    data-testid="stop-btn"
                    onClick={props.onStop}
                    disabled={!canStop}
                    className="px-2.5 py-1 text-xs"
                >
                    <Square className="h-3.5 w-3.5" />
                    <span>{t.workspace.stopButton}</span>
                </Button>
            </div>
        </div>
    );
}

function LocatorChipBanner({
    locator,
    onClear,
}: {
    locator: VisualEditLocator;
    onClear: () => void;
}) {
    const { t } = useI18n();
    return (
        <div
            data-testid="composer-locator-chip"
            className="flex items-center justify-between gap-2 rounded-lg border border-blue-200 bg-[var(--accent-subtle)] px-2.5 py-1.5 text-xs text-[var(--accent)]"
        >
            <span className="truncate font-mono">
                {t.workspace.visualEditAttached}: {locator.sourceFile}:{locator.sourceLine}:
                {locator.sourceColumn}
            </span>
            <button
                type="button"
                onClick={onClear}
                aria-label={t.workspace.clearChip}
                className="cursor-pointer"
            >
                <X className="h-3.5 w-3.5" />
            </button>
        </div>
    );
}

function ComposerForm(props: {
    draft: string;
    locator: VisualEditLocator | null;
    onDraftChange: (value: string) => void;
    onClearLocator: () => void;
    onSendInstruction: () => void;
}) {
    const { t } = useI18n();
    function handleSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (props.draft.trim().length > 0) {
            props.onSendInstruction();
        }
    }

    return (
        <>
            {props.locator ? (
                <LocatorChipBanner locator={props.locator} onClear={props.onClearLocator} />
            ) : null}
            <form onSubmit={handleSubmit} className="space-y-2">
                <textarea
                    data-testid="workspace-composer"
                    value={props.draft}
                    onChange={(event) => props.onDraftChange(event.target.value)}
                    placeholder={t.workspace.composerPlaceholder}
                    rows={3}
                    className="w-full resize-none rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] p-2.5 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                />
                <div className="flex justify-end">
                    <Button
                        type="submit"
                        data-testid="workspace-send-btn"
                        disabled={props.draft.trim().length === 0}
                        className="px-3.5 py-1.5 text-xs"
                    >
                        <Send className="h-3.5 w-3.5" />
                        <span>{t.workspace.composerSend}</span>
                    </Button>
                </div>
            </form>
        </>
    );
}

function MessageStreamList({ messages }: { messages: WorkspaceMessage[] }) {
    return (
        <div className="space-y-2.5 pt-1">
            {messages.map((msg) => (
                <div
                    key={msg.id}
                    className={`rounded-xl px-3 py-2.5 text-sm ${
                        msg.role === "user"
                            ? "ml-6 bg-[var(--accent-subtle)] text-[var(--text-primary)] border border-blue-100"
                            : "mr-4 bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--border-default)]"
                    }`}
                >
                    <p className="whitespace-pre-wrap leading-relaxed">{msg.content}</p>
                </div>
            ))}
        </div>
    );
}

function PausedResumeBanner({ onResume }: { onResume: () => void }) {
    const { t } = useI18n();
    return (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-xs text-[var(--warning)]">
            <span>{t.workspace.pausedBannerTitle}</span>
            <Button variant="secondary" onClick={onResume} className="px-2.5 py-1 text-xs shrink-0">
                <Play className="h-3 w-3" />
                <span>{t.workspace.resumeButton}</span>
            </Button>
        </div>
    );
}

export interface ConversationPanelProps {
    status: OperationStatus;
    phase: OperationPhase;
    detailPurged: boolean;
    steps: WorkspaceStep[];
    interaction: WorkspaceInteraction | null;
    messages: WorkspaceMessage[];
    draft: string;
    deliveryMode: InstructionDeliveryMode;
    visualEditLocator: VisualEditLocator | null;
    onDraftChange: (value: string) => void;
    onDeliveryModeChange: (mode: InstructionDeliveryMode) => void;
    onClearLocator: () => void;
    onSendInstruction: () => void;
    onInterrupt: () => void;
    onStop: () => void;
    onResume: () => void;
    onApproveHitl: () => void;
    onRejectHitl: () => void;
    onRevalidateHitl: () => void;
}

export function ConversationPanel(props: ConversationPanelProps) {
    return (
        <aside className="flex h-full flex-col border-r border-[var(--border-default)] bg-[var(--bg-canvas)]">
            <div className="flex-1 overflow-y-auto p-3.5 space-y-3">
                <PhaseProgressBar status={props.status} phase={props.phase} />
                <StepTraceAccordion steps={props.steps} detailPurged={props.detailPurged} />
                {props.interaction ? (
                    <HitlApprovalCard
                        interaction={props.interaction}
                        onApprove={props.onApproveHitl}
                        onReject={props.onRejectHitl}
                        onRevalidate={props.onRevalidateHitl}
                        onModifyPlan={() =>
                            props.onDraftChange(`${props.draft} [Plan Revision] `.trimStart())
                        }
                    />
                ) : null}
                <MessageStreamList messages={props.messages} />
            </div>
            <div className="border-t border-[var(--border-default)] bg-[var(--bg-surface)] p-3 space-y-2.5">
                {props.status === "paused" ? (
                    <PausedResumeBanner onResume={props.onResume} />
                ) : null}
                <RunningControlsBar
                    status={props.status}
                    deliveryMode={props.deliveryMode}
                    onDeliveryModeChange={props.onDeliveryModeChange}
                    onInterrupt={props.onInterrupt}
                    onStop={props.onStop}
                />
                <ComposerForm
                    draft={props.draft}
                    locator={props.visualEditLocator}
                    onDraftChange={props.onDraftChange}
                    onClearLocator={props.onClearLocator}
                    onSendInstruction={props.onSendInstruction}
                />
            </div>
        </aside>
    );
}
