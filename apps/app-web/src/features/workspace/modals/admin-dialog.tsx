import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
    appAdminActionResultSchema,
    appAdminBootstrapRequestSchema,
    appAdminResetRequestSchema,
} from "@app-builder/contracts";
import { Button } from "../../../components/ui/button.js";
import { Modal } from "../../../components/ui/modal.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { apiRequest } from "../../../lib/api-client.js";
import { errorCode } from "../../../lib/error-messages.js";
import { queryKeys } from "../../../lib/query-keys.js";
import { randomUuid } from "../../../lib/uuid.js";

type AdminRequest = { email: string; password: string } | { newPassword: string; confirmed: true };

function useAdminAction(projectId: string, reset: boolean, onClose: () => void) {
    const client = useQueryClient();
    const key = useRef<string | null>(null);
    const path = `/api/v1/projects/${encodeURIComponent(projectId)}/app-admin/${reset ? "reset" : "bootstrap"}`;
    return useMutation({
        mutationFn: async (body: AdminRequest) => {
            key.current ??= randomUuid();
            return (
                await apiRequest(path, {
                    method: "POST",
                    body,
                    idempotencyKey: key.current,
                    schema: appAdminActionResultSchema,
                })
            ).data;
        },
        onSuccess: async (result) => {
            await client.invalidateQueries({ queryKey: queryKeys.projectSnapshot(projectId) });
            if (result.provisioning !== "pending_runtime") {
                onClose();
            }
        },
    });
}

function parseAdminForm(form: FormData, reset: boolean) {
    const password = form.get("password");
    return reset
        ? appAdminResetRequestSchema.safeParse({
              newPassword: password,
              confirmed: form.has("confirmed"),
          })
        : appAdminBootstrapRequestSchema.safeParse({ email: form.get("email"), password });
}

const inputCls = "rounded border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2 py-1";

function AdminEmailField({ busy }: { busy: boolean }) {
    const { t } = useI18n();
    return (
        <label className="grid gap-1">
            {t.workspace.adminEmail}
            <input
                className={inputCls}
                required
                name="email"
                type="email"
                autoComplete="username"
                disabled={busy}
            />
        </label>
    );
}

function AdminFields({
    reset,
    busy,
    confirm,
}: {
    reset: boolean;
    busy: boolean;
    confirm: boolean;
}) {
    const { t } = useI18n();
    return (
        <>
            {!reset ? <AdminEmailField busy={busy} /> : null}
            <label className="grid gap-1">
                {t.workspace.adminPassword}
                <input
                    className={inputCls}
                    required
                    name="password"
                    type="password"
                    minLength={10}
                    maxLength={128}
                    autoComplete="new-password"
                    disabled={busy}
                />
            </label>
            {reset ? (
                <label className="flex items-center gap-2">
                    <input type="checkbox" name="confirmed" required disabled={busy} />
                    {t.workspace.adminResetAcknowledgement}
                </label>
            ) : null}
            <Button
                variant={reset ? "danger" : "primary"}
                type="submit"
                disabled={busy || !confirm}
            >
                {busy ? t.common.loading : t.common.confirm}
            </Button>
        </>
    );
}

export function AdminDialog({
    projectId,
    reset,
    onClose,
}: {
    projectId: string;
    reset: boolean;
    onClose: () => void;
}) {
    const { t } = useI18n();
    const action = useAdminAction(projectId, reset, onClose);
    const [invalid, setInvalid] = useState(false);
    const errorKey = invalid ? "VALIDATION_ERROR" : (errorCode(action.error) ?? "INTERNAL_ERROR");
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (action.isPending || action.isSuccess) return;
        const payload = parseAdminForm(new FormData(event.currentTarget), reset);
        setInvalid(!payload.success);
        if (payload.success) action.mutate(payload.data);
    };
    const clearErrors = () => {
        setInvalid(false);
        if (action.isError) action.reset();
    };
    return (
        <Modal
            open
            onClose={onClose}
            title={reset ? t.workspace.adminReset : t.workspace.adminInitialize}
            description={reset ? t.workspace.adminResetWarning : undefined}
            closeLabel={t.common.close}
            danger={reset}
        >
            <form className="space-y-3 text-sm" onSubmit={submit} onChange={clearErrors}>
                {action.data?.provisioning === "pending_runtime" ? (
                    <p role="status">{t.workspace.adminPendingRuntime}</p>
                ) : (
                    <AdminFields
                        reset={reset}
                        busy={action.isPending}
                        confirm={!action.isSuccess}
                    />
                )}
                {invalid || action.isError ? <p role="alert">{t.errors[errorKey]}</p> : null}
            </form>
        </Modal>
    );
}
