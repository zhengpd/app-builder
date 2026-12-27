import { useState } from "react";
import type { InteractionKind, OperationDetailResponse } from "@app-builder/contracts";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Card } from "../../../components/ui/card.js";
import { MarkdownContent } from "../../../components/ui/markdown-content.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import type { TranslationBundle } from "../../../i18n/index.js";
import { projectChatPath } from "./chat-data.js";
import type { ChatMutation } from "./chat-mutations.js";

type Interaction = NonNullable<OperationDetailResponse["interactions"]>[number];
type RespondFn = (
    decision: "approve" | "reject" | "answer",
    payload?: Record<string, unknown>,
) => void;

interface ClarificationOption {
    id: string;
    label: string;
    recommended?: boolean;
}

function interactionTitle(kind: InteractionKind, t: TranslationBundle["workspace"]) {
    return {
        clarification: t.hitlClarificationTitle,
        plan_approval: t.hitlPlanApprovalTitle,
        delivery_confirmation: t.hitlDeliveryConfirmationTitle,
        scope_change_confirmation: t.hitlScopeChangeTitle,
        base_version_confirmation: t.hitlBaseVersionTitle,
        screenshot_confirmation: t.hitlScreenshotTitle,
        external_api_downgrade: t.hitlExternalApiDowngradeTitle,
    }[kind];
}

function parseOptions(raw: unknown): ClarificationOption[] {
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((item, idx) => {
        if (typeof item === "string" && item.trim()) return [{ id: String(idx), label: item }];
        if (
            item &&
            typeof item === "object" &&
            typeof (item as { label?: unknown }).label === "string"
        ) {
            const obj = item as { id?: string; label: string; recommended?: boolean };
            return [{ id: obj.id ?? String(idx), label: obj.label, recommended: obj.recommended }];
        }
        return [];
    });
}

function InteractionText({ payload }: { payload: Record<string, unknown> }) {
    const text = [
        payload.title,
        payload.question ?? payload.q,
        payload.description ?? payload.summary,
        payload.impact,
        payload.downgradeNote,
    ].filter((item): item is string => typeof item === "string" && item.length > 0);
    const bullets = Array.isArray(payload.bullets)
        ? payload.bullets.filter((item): item is string => typeof item === "string")
        : [];
    return (
        <div className="space-y-2 text-sm">
            {text.map((item, i) => (
                <MarkdownContent key={i} content={item} />
            ))}
            {bullets.length ? (
                <ul className="list-disc space-y-1 pl-4">
                    {bullets.map((item, i) => (
                        <li key={i}>{item}</li>
                    ))}
                </ul>
            ) : null}
        </div>
    );
}

function ClarificationAnswer({
    options,
    onAnswer,
    disabled,
}: {
    options: ClarificationOption[];
    onAnswer: (answer: string, optionId?: string) => void;
    disabled: boolean;
}) {
    const { t } = useI18n();
    const [answer, setAnswer] = useState("");
    return (
        <div className="w-full space-y-2">
            {options.length ? (
                <div className="flex flex-wrap gap-1.5" aria-label={t.workspace.hitlOptionsLabel}>
                    {options.map((opt) => (
                        <Button
                            key={opt.id}
                            variant={opt.recommended ? "primary" : "secondary"}
                            className="h-auto whitespace-normal py-1.5 text-left"
                            disabled={disabled}
                            onClick={() => onAnswer(opt.label, opt.id)}
                        >
                            <span>{opt.label}</span>
                            {opt.recommended ? (
                                <Badge tone="accent">{t.workspace.hitlRecommendedBadge}</Badge>
                            ) : null}
                        </Button>
                    ))}
                </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
                <input
                    aria-label={t.workspace.hitlClarificationTitle}
                    maxLength={4000}
                    disabled={disabled}
                    className="min-w-0 flex-1 rounded-md border px-2 py-1 text-sm disabled:cursor-not-allowed disabled:opacity-50"
                    value={answer}
                    onChange={(event) => setAnswer(event.target.value)}
                />
                <Button
                    disabled={disabled || !answer.trim()}
                    onClick={() => onAnswer(answer.trim())}
                >
                    {t.workspace.composerSend}
                </Button>
            </div>
        </div>
    );
}

function PrimaryInteractionAction(props: {
    interaction: Interaction;
    busy: boolean;
    respond: RespondFn;
}) {
    const { interaction, busy, respond } = props;
    const { t } = useI18n();
    const { kind, promptPayload } = interaction;
    if (kind === "clarification") {
        return (
            <ClarificationAnswer
                options={parseOptions(promptPayload.options)}
                disabled={busy}
                onAnswer={(answer, optionId) => respond("answer", { answer, optionId })}
            />
        );
    }
    if (kind === "base_version_confirmation") {
        const choose = (choice: "use_latest" | "keep_original") => respond("approve", { choice });
        return (
            <>
                <Button disabled={busy} onClick={() => choose("use_latest")}>
                    {t.workspace.hitlUseLatestVersion}
                </Button>
                <Button variant="secondary" disabled={busy} onClick={() => choose("keep_original")}>
                    {t.workspace.hitlKeepOriginalVersion}
                </Button>
            </>
        );
    }
    if (kind === "screenshot_confirmation") {
        return (
            <p className="w-full text-xs text-[var(--text-secondary)]">
                {t.workspace.hitlScreenshotGuide}
            </p>
        );
    }
    return (
        <Button disabled={busy} onClick={() => respond("approve")}>
            {t.workspace.hitlApprove}
        </Button>
    );
}

function PendingInteractionActions({
    interaction,
    busy,
    respond,
    revise,
    activePlanRef,
    activePlanMode,
}: {
    interaction: Interaction;
    busy: boolean;
    respond: RespondFn;
    revise: (artifactId: string | null) => void;
    activePlanRef?: string | null;
    activePlanMode?: "build" | "plan";
}) {
    const { t } = useI18n();
    const { kind, promptPayload } = interaction;
    const planArtifactId =
        typeof promptPayload.planArtifactId === "string" ? promptPayload.planArtifactId : null;
    const isRevisingThis =
        Boolean(planArtifactId && activePlanRef === planArtifactId) && activePlanMode === "plan";
    return (
        <div className="flex flex-wrap gap-2">
            <PrimaryInteractionAction interaction={interaction} busy={busy} respond={respond} />
            {kind === "plan_approval" ? (
                <Button
                    variant="secondary"
                    disabled={busy || isRevisingThis}
                    aria-pressed={isRevisingThis || undefined}
                    onClick={() => revise(planArtifactId)}
                >
                    {isRevisingThis ? t.workspace.planCardRevising : t.workspace.hitlModifyPlan}
                </Button>
            ) : null}
            {kind !== "clarification" ? (
                <Button variant="ghost" disabled={busy} onClick={() => respond("reject")}>
                    {t.workspace.hitlReject}
                </Button>
            ) : null}
        </div>
    );
}

interface ChatInteractionCardProps {
    projectId: string;
    interaction: Interaction;
    mutation: ChatMutation;
    disabled?: boolean;
    activePlanRef?: string | null;
    activePlanMode?: "build" | "plan";
    revise: (artifactId: string | null) => void;
}

export function ChatInteractionCard(props: ChatInteractionCardProps) {
    const { projectId, interaction, mutation, disabled = false, revise } = props;
    const { t } = useI18n();
    const { kind, status, promptPayload } = interaction;
    const isBusy = mutation.busy || disabled;
    const path = `${projectChatPath(projectId)}/operations/${encodeURIComponent(interaction.operationId)}/interactions/${encodeURIComponent(interaction.id)}`;
    const respond: RespondFn = (decision, payload) =>
        void mutation.submit({ path: `${path}/respond`, body: { decision, payload } });
    return (
        <Card className="space-y-2 p-3" data-testid="hitl-card">
            <h3 className="text-sm font-semibold">{interactionTitle(kind, t.workspace)}</h3>
            <InteractionText payload={promptPayload} />
            {status === "expired" || status === "superseded" ? (
                <div className="space-y-1">
                    <p className="text-sm">
                        {status === "expired"
                            ? t.workspace.hitlExpiredNotice
                            : t.workspace.hitlSupersededNotice}
                    </p>
                    <Button
                        variant="secondary"
                        disabled={isBusy}
                        onClick={() => void mutation.submit({ path: `${path}/revalidate` })}
                    >
                        {t.workspace.hitlRevalidate}
                    </Button>
                </div>
            ) : status === "pending" ? (
                <PendingInteractionActions
                    interaction={interaction}
                    busy={isBusy}
                    respond={respond}
                    revise={revise}
                    activePlanRef={props.activePlanRef}
                    activePlanMode={props.activePlanMode}
                />
            ) : null}
        </Card>
    );
}
