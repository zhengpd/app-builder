import { useState } from "react";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Modal } from "../../../components/ui/modal.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { useArtifactDetail, useProjectPlans } from "./chat-data.js";

function PlanArtifactBody({
    projectId,
    artifactId,
    onRevise,
    onStartBuild,
}: {
    projectId: string;
    artifactId: string;
    onRevise: (artifactId: string) => void;
    onStartBuild?: (artifactId: string) => void;
}) {
    const { t } = useI18n();
    const detail = useArtifactDetail(projectId, artifactId);
    if (detail.isPending) return <p role="status">{t.common.loading}</p>;
    if (detail.isError || !detail.data) return <p role="alert">{t.errors.INTERNAL_ERROR}</p>;
    return (
        <div className="space-y-2 rounded-lg border border-[var(--border-default)] p-3 text-xs">
            <div className="flex items-center justify-between">
                <span className="font-semibold">{detail.data.logicalKey}</span>
                <Badge tone="accent">
                    {t.workspace.planCardRevision} #{detail.data.revision}
                </Badge>
            </div>
            {detail.data.content ? (
                <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--bg-subtle)] p-2">
                    {JSON.stringify(detail.data.content, null, 2)}
                </pre>
            ) : null}
            <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => onRevise(artifactId)}>
                    {t.workspace.hitlModifyPlan}
                </Button>
                {onStartBuild ? (
                    <Button onClick={() => onStartBuild(artifactId)}>
                        {t.workspace.planCardStartBuild}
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

export function PlanHistoryModal(props: {
    projectId: string;
    open: boolean;
    onClose: () => void;
    onRevise: (artifactId: string) => void;
    onStartBuild?: (artifactId: string) => void;
}) {
    const { projectId, open, onClose, onRevise, onStartBuild } = props;
    const { t } = useI18n();
    const plans = useProjectPlans(projectId, open);
    const [selectedId, setSelectedId] = useState<string | null>(null);
    const activeId = selectedId ?? plans.data?.[0]?.id ?? null;
    if (!open) return null;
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
                {plans.isSuccess && plans.data.length === 0 ? (
                    <p className="text-[var(--text-muted)]">{t.workspace.plansHistoryEmpty}</p>
                ) : null}
                <PlanTabs plans={plans.data ?? []} activeId={activeId} onSelect={setSelectedId} />
                {activeId ? (
                    <PlanArtifactBody
                        projectId={projectId}
                        artifactId={activeId}
                        onRevise={(id) => {
                            onClose();
                            onRevise(id);
                        }}
                        onStartBuild={
                            onStartBuild
                                ? (id) => {
                                      onClose();
                                      onStartBuild(id);
                                  }
                                : undefined
                        }
                    />
                ) : null}
            </div>
        </Modal>
    );
}
