import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { createRestoreRequestSchema } from "@app-builder/contracts";
import { useI18n } from "../../../i18n/i18n-context.js";
import { Button } from "../../../components/ui/button.js";
import { Modal } from "../../../components/ui/modal.js";
import { apiRequest } from "../../../lib/api-client.js";
import { errorCode } from "../../../lib/error-messages.js";
import { queryKeys } from "../../../lib/query-keys.js";
import { randomUuid } from "../../../lib/uuid.js";
import { workspaceProjectPath } from "./version-queries.js";

function useRestoreVersion(
    projectId: string,
    sourceVersionId: string,
    currentVersionId: string | null,
    onDone: () => void,
) {
    const { t } = useI18n();
    const client = useQueryClient();
    const key = useRef<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function restore() {
        if (saving) return;
        setSaving(true);
        setError(null);
        try {
            key.current ??= randomUuid();
            await apiRequest(`${workspaceProjectPath(projectId)}/restores`, {
                method: "POST",
                body: createRestoreRequestSchema.parse({
                    sourceVersionId,
                    expectedCurrentVersionId: currentVersionId,
                }),
                idempotencyKey: key.current,
            });
            key.current = null;
            onDone();
            void client.invalidateQueries({ queryKey: queryKeys.project(projectId) });
        } catch (cause) {
            setError(t.errors[errorCode(cause) ?? "INTERNAL_ERROR"]);
        } finally {
            setSaving(false);
        }
    }
    return { saving, error, restore };
}

export function RestoreVersionButton({
    projectId,
    sourceVersionId,
    currentVersionId,
    onAccepted,
}: {
    projectId: string;
    sourceVersionId: string;
    currentVersionId: string | null;
    onAccepted: () => void;
}) {
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    const action = useRestoreVersion(projectId, sourceVersionId, currentVersionId, () => {
        setOpen(false);
        onAccepted();
    });
    return (
        <>
            <Button variant="secondary" onClick={() => setOpen(true)}>
                {t.preview.historicalRestore}
            </Button>
            <Modal
                open={open}
                onClose={() => {
                    if (!action.saving) setOpen(false);
                }}
                title={t.versions.restoreButton}
                closeLabel={t.common.close}
                description={t.versions.restoreConfirmHint}
                footer={
                    <Button disabled={action.saving} onClick={() => void action.restore()}>
                        {action.saving ? t.common.loading : t.common.confirm}
                    </Button>
                }
            >
                {action.error ? <p role="alert">{action.error}</p> : null}
            </Modal>
        </>
    );
}
