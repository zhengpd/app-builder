import type { ReactNode } from "react";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Card } from "../../../components/ui/card.js";
import { MarkdownContent } from "../../../components/ui/markdown-content.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import type { DisplayMessage } from "./chat-data.js";

export interface MessageCardActions {
    onRevisePlan?: (artifactId: string | null) => void;
    onStartBuildFromPlan?: (artifactId: string) => void;
    revisePlanDisabled?: boolean;
    startBuildDisabled?: boolean;
    activePlanRef?: string | null;
    activePlanMode?: "build" | "plan";
    onImplementDesign?: (artifactId: string) => void;
    onRedesign?: (parentArtifactId: string, feedback: string) => Promise<boolean> | void;
    implementDesignDisabled?: boolean;
    redesignDisabled?: boolean;
    onCancelVideoJob?: (jobId: string) => Promise<void> | void;
    onEmbedVideo?: (assetId: string) => Promise<void> | void;
    onReviseVideo?: (
        parentJobId: string,
        prompt: string,
        options?: {
            durationSec: number;
            resolution: "720p" | "1080p";
            aspectRatio: "16:9" | "9:16" | "1:1";
            generateAudio: boolean;
            firstFrameAssetId?: string | null;
        },
    ) => Promise<boolean> | void;
    embedVideoDisabled?: boolean;
    videoActionDisabled?: boolean;
    onOpenPreview?: () => void;
    onOpenChanges?: () => void;
    onOpenQuality?: (target?: { candidateId?: string | null }) => void;
    onOpenVersions?: () => void;
}

function usageLabel(usageKind: string, common: ReturnType<typeof useI18n>["t"]["common"]): string {
    if (usageKind === "web_asset") return common.attachmentUsageWeb;
    if (usageKind === "issue_screenshot") return common.attachmentUsageIssue;
    return common.attachmentUsageStyle;
}

export function MessageAttachmentList({ assets }: { assets: DisplayMessage["assets"] }) {
    const { t } = useI18n();
    if (!assets.length) return null;
    return (
        <div className="mt-2 flex flex-wrap gap-2">
            {assets.map((asset) => (
                <div
                    key={asset.assetId}
                    className="flex items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2 py-1 text-xs"
                >
                    {asset.mimeType.startsWith("image/") ? (
                        <img
                            src={`/api/v1/assets/${encodeURIComponent(asset.assetId)}/content`}
                            alt={asset.filename}
                            className="h-6 w-6 rounded object-cover"
                            loading="lazy"
                        />
                    ) : null}
                    <span className="max-w-36 truncate">{asset.filename}</span>
                    <Badge tone="neutral">{usageLabel(asset.usageKind, t.common)}</Badge>
                </div>
            ))}
        </div>
    );
}

function stringList(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
        : [];
}

function readNum(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readStr(value: unknown): string | null {
    return typeof value === "string" && value.length > 0 ? value : null;
}

function PlanCardActions({
    artifactId,
    actions,
    superseded,
    isRevising,
    isBuilding,
}: {
    artifactId: string | null;
    actions: MessageCardActions;
    superseded: boolean;
    isRevising: boolean;
    isBuilding: boolean;
}) {
    const { t } = useI18n();
    const reviseDisabled = Boolean(actions.revisePlanDisabled) || isRevising;
    const startBuildDisabled = Boolean(actions.startBuildDisabled) || isBuilding;
    if (!actions.onRevisePlan && !(artifactId && actions.onStartBuildFromPlan)) return null;
    return (
        <div className="flex flex-wrap gap-1.5 pt-1">
            {actions.onRevisePlan ? (
                <Button
                    variant={superseded && !isRevising ? "ghost" : "secondary"}
                    size="xs"
                    disabled={reviseDisabled}
                    aria-pressed={isRevising || undefined}
                    onClick={() => actions.onRevisePlan?.(artifactId)}
                >
                    {isRevising ? t.workspace.planCardRevising : t.workspace.hitlModifyPlan}
                </Button>
            ) : null}
            {artifactId && actions.onStartBuildFromPlan ? (
                <Button
                    variant={superseded && !isBuilding ? "secondary" : "primary"}
                    size="xs"
                    disabled={startBuildDisabled}
                    aria-pressed={isBuilding || undefined}
                    onClick={() => actions.onStartBuildFromPlan?.(artifactId)}
                >
                    {isBuilding
                        ? t.workspace.planCardSelectedBuild
                        : t.workspace.planCardStartBuild}
                </Button>
            ) : null}
        </div>
    );
}

interface PlanMessageCardProps {
    message: DisplayMessage;
    actions: MessageCardActions;
    superseded?: boolean;
}

function planCardTone(isAttached: boolean, superseded: boolean): string {
    if (isAttached) return "border-[var(--accent)] ring-1 ring-[var(--accent)]/25";
    if (superseded) return "border-[var(--border-default)] bg-[var(--bg-subtle)]/40";
    return "border-[var(--accent)]/40";
}

export function PlanMessageCard({ message, actions, superseded = false }: PlanMessageCardProps) {
    const { t } = useI18n();
    const meta = message.metadata;
    const revision = readNum(meta.revision);
    const artifactId = readStr(meta.planArtifactId) ?? readStr(meta.artifactId);
    const criteria = stringList(meta.acceptanceCriteria ?? meta.bullets);
    const isAttached = Boolean(artifactId && actions.activePlanRef === artifactId);
    const isRevising = isAttached && actions.activePlanMode === "plan";
    const isBuilding = isAttached && actions.activePlanMode === "build";
    return (
        <Card
            className={`space-y-2 p-3 ${planCardTone(isAttached, superseded)}`}
            data-testid="plan-message-card"
            data-superseded={superseded ? "true" : undefined}
            data-attached={isAttached ? "true" : undefined}
        >
            <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">{t.workspace.planCardTitle}</span>
                <div className="flex items-center gap-1.5">
                    {superseded ? (
                        <Badge tone="neutral">{t.workspace.planCardSuperseded}</Badge>
                    ) : null}
                    {revision ? (
                        <Badge tone={superseded ? "neutral" : "accent"}>
                            {t.workspace.planCardRevision} #{revision}
                        </Badge>
                    ) : null}
                </div>
            </div>
            <MarkdownContent content={message.content} />
            {criteria.length ? (
                <ul className="list-disc space-y-0.5 pl-4 text-xs text-[var(--text-secondary)]">
                    {criteria.map((item, idx) => (
                        <li key={idx}>{item}</li>
                    ))}
                </ul>
            ) : null}
            <PlanCardActions
                artifactId={artifactId}
                actions={actions}
                superseded={superseded}
                isRevising={isRevising}
                isBuilding={isBuilding}
            />
        </Card>
    );
}

function DeliveryStats({ meta }: { meta: Record<string, unknown> }) {
    const { t } = useI18n();
    const baseVersion = readStr(meta.baseVersion);
    const filesChanged = readNum(meta.filesChanged);
    const acceptancePassed = readNum(meta.acceptancePassed);
    const acceptanceTotal = readNum(meta.acceptanceTotal);
    const repairs = readNum(meta.repairRounds);
    return (
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]">
            {baseVersion ? (
                <span>
                    {t.workspace.successCardBaseVersion}: {baseVersion}
                </span>
            ) : null}
            {filesChanged !== null ? (
                <span>
                    {t.workspace.successCardFilesChanged}: {filesChanged}
                </span>
            ) : null}
            {acceptancePassed !== null && acceptanceTotal !== null ? (
                <span>
                    {t.workspace.successCardAcceptance}: {acceptancePassed}/{acceptanceTotal}
                </span>
            ) : null}
            {repairs !== null && repairs > 0 ? (
                <span>
                    {t.workspace.successCardRepairs}: {repairs}
                </span>
            ) : null}
            {meta.externalApiUnverified === true ? (
                <Badge tone="warning">{t.workspace.successCardExternalUnverified}</Badge>
            ) : null}
        </div>
    );
}

export function DeliveryActionLinks({ actions }: { actions: MessageCardActions }) {
    const { t } = useI18n();
    if (
        !actions.onOpenPreview &&
        !actions.onOpenChanges &&
        !actions.onOpenQuality &&
        !actions.onOpenVersions
    ) {
        return null;
    }
    return (
        <div className="flex flex-wrap gap-1.5 pt-1">
            {actions.onOpenPreview ? (
                <Button variant="secondary" size="xs" onClick={actions.onOpenPreview}>
                    {t.workspace.successCardOpenPreview}
                </Button>
            ) : null}
            {actions.onOpenChanges ? (
                <Button variant="ghost" size="xs" onClick={actions.onOpenChanges}>
                    {t.workspace.successCardViewChanges}
                </Button>
            ) : null}
            {actions.onOpenQuality ? (
                <Button variant="ghost" size="xs" onClick={() => actions.onOpenQuality?.()}>
                    {t.workspace.successCardViewQuality}
                </Button>
            ) : null}
            {actions.onOpenVersions ? (
                <Button variant="ghost" size="xs" onClick={actions.onOpenVersions}>
                    {t.workspace.successCardViewVersions}
                </Button>
            ) : null}
        </div>
    );
}

export function DeliveryResultCard({
    message,
    actions,
    footer,
}: {
    message: DisplayMessage;
    actions: MessageCardActions;
    footer?: ReactNode;
}) {
    const { t } = useI18n();
    const versionNumber = readNum(message.metadata.versionNumber);
    const cleanedContent = message.content.replace(/\n*Version v\d+ is now ready\.?$/i, "").trim();
    return (
        <Card className="overflow-hidden border-emerald-200 p-0" data-testid="delivery-result-card">
            <div className="space-y-2 p-3">
                <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold">{t.workspace.successCardTitle}</span>
                    {versionNumber ? <Badge tone="success">V{versionNumber}</Badge> : null}
                </div>
                <MarkdownContent content={cleanedContent || message.content} />
                <DeliveryStats meta={message.metadata} />
                <DeliveryActionLinks actions={actions} />
            </div>
            {footer}
        </Card>
    );
}

export function InstructionFollowupCard({ message }: { message: DisplayMessage }) {
    const { t } = useI18n();
    const mode = readStr(message.metadata.deliveryMode);
    const rev = readNum(message.metadata.inputRevision);
    const visual = message.metadata.visualEditRef as
        | { sourceFile?: string; sourceLine?: number }
        | undefined;
    return (
        <Card className="space-y-1.5 border-sky-200 bg-[var(--bg-subtle)] p-3">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="font-medium">{t.workspace.instructionFollowupTitle}</span>
                {mode ? (
                    <Badge tone="info">
                        {mode === "append_at_safe_point"
                            ? t.workspace.appendMode
                            : t.workspace.steerMode}
                    </Badge>
                ) : null}
                {rev ? <Badge tone="neutral">R{rev}</Badge> : null}
                {visual?.sourceFile ? (
                    <Badge tone="neutral">
                        {visual.sourceFile}:{visual.sourceLine ?? 1}
                    </Badge>
                ) : null}
            </div>
            <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed">
                {message.content}
            </p>
            <MessageAttachmentList assets={message.assets} />
        </Card>
    );
}

function budgetNotice(
    value: unknown,
    workspace: ReturnType<typeof useI18n>["t"]["workspace"],
): string | undefined {
    if (typeof value !== "object" || value === null || !("reason" in value)) return undefined;
    switch (value.reason) {
        case "RUN_COST_LIMIT":
            return workspace.modelCostLimitReached;
        case "RUN_DURATION_LIMIT":
            return workspace.runDurationLimitReached;
        case "RUN_REQUEST_SAFETY_LIMIT":
            return workspace.modelRequestSafetyLimitReached;
        case "MODEL_CONTEXT_LIMIT":
            return workspace.modelContextLimitReached;
        case "TASK_ATTEMPT_LIMIT":
            return workspace.taskAttemptLimitReached;
        default:
            return undefined;
    }
}

export function ErrorNoticeCard({
    message,
    footer,
}: {
    message: DisplayMessage;
    footer?: ReactNode;
}) {
    const { t } = useI18n();
    const code = readStr(message.metadata.errorCode);
    const detail = readStr(message.metadata.errorDetail);
    const localized = code ? t.errors[code as keyof typeof t.errors] : undefined;
    const fallback = /^Model service (is temporarily )?unavailable/i.test(message.content)
        ? t.workspace.modelServiceUnavailable
        : message.content;
    const text =
        budgetNotice(message.metadata.budgetDiagnostic, t.workspace) ?? localized ?? fallback;
    const showDetail = Boolean(detail && detail !== text);
    return (
        <Card
            className="overflow-hidden border-red-200/80 bg-red-50/40 p-0"
            data-testid="error-notice-card"
        >
            <div className="space-y-1.5 p-3">
                <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[var(--danger)]">
                        {t.workspace.errorNoticeTitle}
                    </span>
                    {code ? (
                        <code className="font-mono text-[10px] text-[var(--text-muted)]">
                            {code}
                        </code>
                    ) : null}
                </div>
                <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-[var(--text-secondary)]">
                    {text}
                </p>
                {showDetail ? (
                    <details className="pt-0.5 text-[11px]" data-testid="error-detail-disclosure">
                        <summary className="cursor-pointer select-none font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                            {t.workspace.errorDetailToggle}
                        </summary>
                        <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md border border-red-200/70 bg-[var(--bg-surface)] p-2 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
                            {detail}
                        </pre>
                    </details>
                ) : null}
            </div>
            {footer}
        </Card>
    );
}
