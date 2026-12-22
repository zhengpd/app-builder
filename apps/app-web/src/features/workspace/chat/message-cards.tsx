import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Card } from "../../../components/ui/card.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import type { DisplayMessage } from "./chat-data.js";

export interface MessageCardActions {
    onRevisePlan?: (artifactId: string | null) => void;
    onStartBuildFromPlan?: (artifactId: string) => void;
    onOpenPreview?: () => void;
    onOpenChanges?: () => void;
    onOpenQuality?: () => void;
    onOpenVersions?: () => void;
}

function usageLabel(usageKind: string, home: ReturnType<typeof useI18n>["t"]["home"]): string {
    if (usageKind === "web_asset") return home.usageWebAsset;
    if (usageKind === "issue_screenshot") return home.usageIssueScreenshot;
    return home.usageStyleReference;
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
                    <Badge tone="neutral">{usageLabel(asset.usageKind, t.home)}</Badge>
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

export function PlanMessageCard({
    message,
    actions,
}: {
    message: DisplayMessage;
    actions: MessageCardActions;
}) {
    const { t } = useI18n();
    const meta = message.metadata;
    const revision = readNum(meta.revision);
    const artifactId = readStr(meta.planArtifactId) ?? readStr(meta.artifactId);
    const criteria = stringList(meta.acceptanceCriteria ?? meta.bullets);
    return (
        <Card className="space-y-2 border-[var(--accent)]/40 p-3" data-testid="plan-message-card">
            <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">{t.workspace.planCardTitle}</span>
                {revision ? (
                    <Badge tone="accent">
                        {t.workspace.planCardRevision} #{revision}
                    </Badge>
                ) : null}
            </div>
            <p className="whitespace-pre-wrap break-words text-sm">{message.content}</p>
            {criteria.length ? (
                <ul className="list-disc space-y-0.5 pl-4 text-xs text-[var(--text-secondary)]">
                    {criteria.map((item, idx) => (
                        <li key={idx}>{item}</li>
                    ))}
                </ul>
            ) : null}
            <div className="flex flex-wrap gap-2 pt-1">
                {actions.onRevisePlan ? (
                    <Button variant="secondary" onClick={() => actions.onRevisePlan?.(artifactId)}>
                        {t.workspace.hitlModifyPlan}
                    </Button>
                ) : null}
                {artifactId && actions.onStartBuildFromPlan ? (
                    <Button onClick={() => actions.onStartBuildFromPlan?.(artifactId)}>
                        {t.workspace.planCardStartBuild}
                    </Button>
                ) : null}
            </div>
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
    return (
        <div className="flex flex-wrap gap-1.5 pt-1">
            {actions.onOpenPreview ? (
                <Button variant="secondary" onClick={actions.onOpenPreview}>
                    {t.workspace.successCardOpenPreview}
                </Button>
            ) : null}
            {actions.onOpenChanges ? (
                <Button variant="ghost" onClick={actions.onOpenChanges}>
                    {t.workspace.successCardViewChanges}
                </Button>
            ) : null}
            {actions.onOpenQuality ? (
                <Button variant="ghost" onClick={actions.onOpenQuality}>
                    {t.workspace.successCardViewQuality}
                </Button>
            ) : null}
            {actions.onOpenVersions ? (
                <Button variant="ghost" onClick={actions.onOpenVersions}>
                    {t.workspace.successCardViewVersions}
                </Button>
            ) : null}
        </div>
    );
}

export function DeliveryResultCard({
    message,
    actions,
}: {
    message: DisplayMessage;
    actions: MessageCardActions;
}) {
    const { t } = useI18n();
    const versionNumber = readNum(message.metadata.versionNumber);
    return (
        <Card className="space-y-2 border-emerald-200 p-3" data-testid="delivery-result-card">
            <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">{t.workspace.successCardTitle}</span>
                {versionNumber ? <Badge tone="success">V{versionNumber}</Badge> : null}
            </div>
            <p className="whitespace-pre-wrap break-words text-sm">{message.content}</p>
            <DeliveryStats meta={message.metadata} />
            <DeliveryActionLinks actions={actions} />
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
            <p className="whitespace-pre-wrap break-words text-sm">{message.content}</p>
            <MessageAttachmentList assets={message.assets} />
        </Card>
    );
}

export function ErrorNoticeCard({ message }: { message: DisplayMessage }) {
    const { t } = useI18n();
    return (
        <Card className="space-y-1 border-red-200 bg-red-50/40 p-3" data-testid="error-notice-card">
            <span className="text-xs font-semibold text-[var(--danger)]">
                {t.workspace.errorNoticeTitle}
            </span>
            <p className="whitespace-pre-wrap break-words text-sm">{message.content}</p>
        </Card>
    );
}
