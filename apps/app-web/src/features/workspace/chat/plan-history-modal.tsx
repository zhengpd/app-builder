import { useState } from "react";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Modal } from "../../../components/ui/modal.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { useArtifactDetail, useProjectPlans } from "./chat-data.js";

function isPlanSuperseded(
    plans: ReadonlyArray<{ id: string; logicalKey: string; revision: number }>,
    targetId: string,
): boolean {
    const current = plans.find((plan) => plan.id === targetId);
    if (!current) return false;
    return plans.some(
        (plan) => plan.logicalKey === current.logicalKey && plan.revision > current.revision,
    );
}

interface PlanArtifactBodyProps {
    projectId: string;
    artifactId: string;
    superseded: boolean;
    reviseDisabled: boolean;
    startBuildDisabled: boolean;
    activePlanRef?: string | null;
    activePlanMode?: "build" | "plan";
    onRevise: (artifactId: string) => void;
    onStartBuild?: (artifactId: string) => void;
}

function PlanArtifactBody(props: PlanArtifactBodyProps) {
    const { t } = useI18n();
    const { projectId, artifactId, superseded, activePlanRef, activePlanMode } = props;
    const detail = useArtifactDetail(projectId, artifactId);
    if (detail.isPending) return <p role="status">{t.common.loading}</p>;
    if (detail.isError || !detail.data) return <p role="alert">{t.errors.INTERNAL_ERROR}</p>;
    const isAttached = activePlanRef === artifactId;
    const isRevising = isAttached && activePlanMode === "plan";
    const isBuilding = isAttached && activePlanMode === "build";
    return (
        <div className="space-y-2 rounded-lg border border-[var(--border-default)] p-3 text-xs">
            <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">{detail.data.logicalKey}</span>
                <div className="flex items-center gap-1.5">
                    {superseded ? (
                        <Badge tone="neutral">{t.workspace.planCardSuperseded}</Badge>
                    ) : null}
                    <Badge tone={superseded ? "neutral" : "accent"}>
                        {t.workspace.planCardRevision} #{detail.data.revision}
                    </Badge>
                </div>
            </div>
            {detail.data.content ? (
                <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--bg-subtle)] p-2">
                    {JSON.stringify(detail.data.content, null, 2)}
                </pre>
            ) : null}
            <div className="flex flex-wrap gap-2">
                <Button
                    variant={superseded && !isRevising ? "ghost" : "secondary"}
                    disabled={props.reviseDisabled || isRevising}
                    onClick={() => props.onRevise(artifactId)}
                >
                    {isRevising ? t.workspace.planCardRevising : t.workspace.hitlModifyPlan}
                </Button>
                {props.onStartBuild ? (
                    <Button
                        variant={superseded && !isBuilding ? "secondary" : "primary"}
                        disabled={props.startBuildDisabled || isBuilding}
                        onClick={() => props.onStartBuild?.(artifactId)}
                    >
                        {isBuilding
                            ? t.workspace.planCardSelectedBuild
                            : t.workspace.planCardStartBuild}
                    </Button>
                ) : null}
            </div>
        </div>
    );
}

function PlanTabs({
    plans,
    activeId,
    onSelect,
}: {
    plans: Array<{ id: string; logicalKey: string; revision: number }>;
    activeId: string | null;
    onSelect: (id: string) => void;
}) {
    if (!plans.length) return null;
    return (
        <div className="flex flex-wrap gap-1.5">
            {plans.map((plan) => (
                <Button
                    key={plan.id}
                    variant={plan.id === activeId ? "primary" : "secondary"}
                    onClick={() => onSelect(plan.id)}
                >
                    {plan.logicalKey} #{plan.revision}
                </Button>
            ))}
        </div>
    );
}

interface PlanHistoryModalProps {
    projectId: string;
    open: boolean;
    onClose: () => void;
    onRevise: (artifactId: string) => void;
    onStartBuild?: (artifactId: string) => void;
    reviseDisabled?: boolean;
    startBuildDisabled?: boolean;
    activePlanRef?: string | null;
    activePlanMode?: "build" | "plan";
}

function resolveActivePlanId(
    plans: ReadonlyArray<{ id: string }>,
    selectedId: string | null,
): string | null {
    return selectedId && plans.some((plan) => plan.id === selectedId)
        ? selectedId
        : (plans[0]?.id ?? null);
}

export function PlanHistoryModal(props: PlanHistoryModalProps) {
    const { projectId, open, onClose, onRevise, onStartBuild } = props;
    const { t } = useI18n();
    const plans = useProjectPlans(projectId, open);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const list = plans.data ?? [];
    const activeId = resolveActivePlanId(list, selectedId);
    if (!open) return null;
    const wrap = (fn: (id: string) => void) => (id: string) => {
        onClose();
        fn(id);
    };
    return (
        <Modal
            open
            title={t.workspace.plansHistoryTitle}
            closeLabel={t.common.close}
            onClose={onClose}
        >
            <div className="space-y-3 text-sm">
                {plans.isPending ? <p role="status">{t.common.loading}</p> : null}
                {plans.isError ? <p role="alert">{t.errors.INTERNAL_ERROR}</p> : null}
                {plans.isSuccess && list.length === 0 ? (
                    <p className="text-[var(--text-muted)]">{t.workspace.plansHistoryEmpty}</p>
                ) : null}
                <PlanTabs plans={list} activeId={activeId} onSelect={setSelectedId} />
                {activeId ? (
                    <PlanArtifactBody
                        projectId={projectId}
                        artifactId={activeId}
                        superseded={isPlanSuperseded(list, activeId)}
                        reviseDisabled={Boolean(props.reviseDisabled)}
                        startBuildDisabled={Boolean(props.startBuildDisabled)}
                        activePlanRef={props.activePlanRef}
                        activePlanMode={props.activePlanMode}
                        onRevise={wrap(onRevise)}
                        onStartBuild={onStartBuild ? wrap(onStartBuild) : undefined}
                    />
                ) : null}
            </div>
        </Modal>
    );
}
