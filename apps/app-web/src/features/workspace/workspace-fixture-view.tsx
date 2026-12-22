import { useState } from "react";
import type { InstructionDeliveryMode } from "@app-builder/contracts";
import { Button } from "../../components/ui/button.js";
import { useI18n } from "../../i18n/i18n-context.js";
import { useDraft } from "../../stores/draft-store.js";
import { ConversationPanel } from "./conversation-panel.js";
import type { VisualEditLocator, WorkspaceState } from "./types/workspace-model.js";

function useFixtureState(projectId: string, initialState: WorkspaceState) {
    const [state, setState] = useState<WorkspaceState>(initialState);
    const [locator, setLocator] = useState<VisualEditLocator | null>(null);
    const { draft, update } = useDraft(projectId);

    const handleSend = () => {
        if (!draft.text.trim()) return;
        setState((prev) => ({
            ...prev,
            messages: [
                ...prev.messages,
                {
                    id: `msg_${Date.now()}`,
                    role: "user",
                    content: draft.text.trim(),
                    deliveryMode: draft.deliveryMode,
                    createdAt: new Date().toISOString(),
                },
            ],
        }));
        update({ text: "" });
        setLocator(null);
    };

    const setHitl = (status: "answered" | "rejected" | "pending") =>
        setState((prev) => ({
            ...prev,
            interaction: prev.interaction ? { ...prev.interaction, status } : null,
        }));

    return { state, setState, locator, setLocator, draft, update, handleSend, setHitl };
}

/** Test-only static fixture shell used by app.browser.test.tsx; production always uses LiveWorkspace. */
export function WorkspaceFixtureView({
    projectId,
    initialState,
}: {
    projectId: string;
    initialState: WorkspaceState;
}) {
    const { t, toggleLocale } = useI18n();
    const fx = useFixtureState(projectId, initialState);
    const setStatus = (operationStatus: WorkspaceState["operationStatus"]) =>
        fx.setState((prev) => ({ ...prev, operationStatus }));

    return (
        <div className="flex h-screen flex-col bg-[var(--bg-canvas)]">
            <header className="flex h-[52px] items-center justify-between border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-4">
                <h1 data-testid="workspace-title" className="truncate text-sm font-semibold">
                    {fx.state.projectName}
                </h1>
                <Button variant="secondary" data-testid="locale-toggle" onClick={toggleLocale}>
                    {t.common.switchLanguage}
                </Button>
            </header>
            <div className="flex-1 overflow-hidden">
                <ConversationPanel
                    status={fx.state.operationStatus}
                    phase={fx.state.operationPhase}
                    detailPurged={fx.state.detailPurged}
                    steps={fx.state.steps}
                    interaction={fx.state.interaction}
                    messages={fx.state.messages}
                    draft={fx.draft.text}
                    deliveryMode={fx.draft.deliveryMode}
                    visualEditLocator={fx.locator}
                    onDraftChange={(text) => fx.update({ text })}
                    onDeliveryModeChange={(deliveryMode: InstructionDeliveryMode) =>
                        fx.update({ deliveryMode })
                    }
                    onClearLocator={() => fx.setLocator(null)}
                    onSendInstruction={fx.handleSend}
                    onInterrupt={() => setStatus("paused")}
                    onStop={() => setStatus("cancelled")}
                    onResume={() => setStatus("running")}
                    onApproveHitl={() => fx.setHitl("answered")}
                    onRejectHitl={() => fx.setHitl("rejected")}
                    onRevalidateHitl={() => fx.setHitl("pending")}
                />
            </div>
        </div>
    );
}
