import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import {
    versionSummaryDtoSchema,
    type projectWorkspaceSnapshotSchema,
} from "@app-builder/contracts";
import { Badge } from "../../../components/ui/badge.js";
import { Button } from "../../../components/ui/button.js";
import { Modal } from "../../../components/ui/modal.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { apiRequest } from "../../../lib/api-client.js";
import { apiDownload } from "../../../lib/api-transfer.js";
import { errorCode } from "../../../lib/error-messages.js";
import { queryKeys } from "../../../lib/query-keys.js";
import { useSession } from "../../session/session-context.js";
import { AdminDialog } from "../modals/admin-dialog.js";
import { ShareDialog } from "../modals/share-dialog.js";

type ProjectSnapshot = ReturnType<typeof projectWorkspaceSnapshotSchema.parse>;
type ProjectAction = "rename" | "archive" | "delete" | "remix";
type ProjectDialog = ProjectAction | "share" | "admin";

interface ProjectContext {
    snapshot: ProjectSnapshot;
    versionId: string | null;
}

function useProjectAction({ snapshot, versionId }: ProjectContext, close: () => void) {
    const client = useQueryClient();
    const navigate = useNavigate();
    const key = useRef(crypto.randomUUID());
    const url = `/api/v1/projects/${encodeURIComponent(snapshot.id)}`;
    return useMutation({
        mutationFn: async ({ action, name }: { action: ProjectAction; name?: string }) => {
            switch (action) {
                case "rename":
                    await apiRequest(url, { method: "PATCH", body: { name } });
                    break;
                case "archive":
                    await apiRequest(url, {
                        method: "PATCH",
                        body: { archived: !snapshot.archivedAt },
                    });
                    break;
                case "delete":
                    await apiRequest(url, { method: "DELETE" });
                    return "/";
                case "remix": {
                    const { data } = await apiRequest<{ projectId: string }>(url + "/remix", {
                        method: "POST",
                        body: { versionId },
                        idempotencyKey: key.current,
                    });
                    return `/projects/${encodeURIComponent(data.projectId)}`;
                }
            }
        },
        onSuccess: async (destination) => {
            await Promise.all([
                client.invalidateQueries({ queryKey: queryKeys.projectSnapshot(snapshot.id) }),
                client.invalidateQueries({ queryKey: ["projects"] }),
            ]);
            close();
            if (destination) navigate(destination);
        },
    });
}

function projectActionCopy(
    action: ProjectAction,
    archivedAt: string | null,
    t: ReturnType<typeof useI18n>["t"],
) {
    const title = {
        rename: t.home.renameProject,
        archive: archivedAt ? t.workspace.unarchiveProjectAction : t.workspace.archiveProjectAction,
        delete: t.home.deleteConfirmTitle,
        remix: t.workspace.ownerRemixAction,
    }[action];
    const description =
        action === "delete"
            ? t.home.deleteConfirmBody
            : action === "remix"
              ? t.workspace.ownerRemixConfirmation
              : undefined;
    return { title, description };
}

function ProjectActionDialog(props: {
    action: ProjectAction;
    context: ProjectContext;
    close: () => void;
}) {
    const { action, context, close } = props;
    const { t } = useI18n();
    const mutation = useProjectAction(context, close);
    const { title, description } = projectActionCopy(action, context.snapshot.archivedAt, t);
    const onSubmit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (mutation.isPending) return;
        const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
        if (action !== "rename" || name) mutation.mutate({ action, name });
    };
    return (
        <Modal
            open
            title={title}
            description={description}
            closeLabel={t.common.close}
            onClose={close}
            danger={action === "delete"}
        >
            <form onSubmit={onSubmit} className="space-y-3">
                {action === "rename" ? (
                    <input
                        name="name"
                        defaultValue={context.snapshot.name}
                        required
                        maxLength={120}
                        aria-label={t.home.renameProject}
                        className="w-full rounded border border-[var(--border-default)] p-2"
                    />
                ) : null}
                {mutation.isError ? (
                    <p role="alert">{t.errors[errorCode(mutation.error) ?? "INTERNAL_ERROR"]}</p>
                ) : null}
                <Button
                    type="submit"
                    variant={action === "delete" ? "danger" : "primary"}
                    disabled={mutation.isPending}
                >
                    {mutation.isPending ? t.common.loading : t.common.confirm}
                </Button>
            </form>
        </Modal>
    );
}

export function VersionPicker({
    context,
    onViewVersion,
}: {
    context: ProjectContext;
    onViewVersion: (id: string | null) => void;
}) {
    const { t } = useI18n();
    const { snapshot, versionId } = context;
    const versions = useQuery({
        queryKey: [...queryKeys.versions(snapshot.id), "top-bar"],
        enabled: Boolean(snapshot.currentVersionId),
        queryFn: async ({ signal }) =>
            (
                await apiRequest(`/api/v1/projects/${encodeURIComponent(snapshot.id)}/versions`, {
                    signal,
                    schema: versionSummaryDtoSchema.array(),
                })
            ).data,
    });
    return (
        <select
            aria-label={t.versions.versionDropdownLabel}
            value={versionId ?? ""}
            onChange={(event) => onViewVersion(event.target.value || null)}
            className="min-w-0 max-w-44 rounded border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2 py-1 text-sm"
        >
            <option value="">{t.workspace.composerBackToLatest}</option>
            {versions.data
                ?.filter((version) => !version.isCurrent)
                .map((version) => (
                    <option key={version.id} value={version.id}>
                        V{version.versionNumber} · {version.summary}
                    </option>
                ))}
        </select>
    );
}

function MoreActionsSelect({
    archivedAt,
    versionId,
    opened,
    onOpen,
}: {
    archivedAt: string | null;
    versionId: string | null;
    opened: ProjectDialog | null;
    onOpen: (dialog: ProjectDialog | null) => void;
}) {
    const { t } = useI18n();
    return (
        <select
            aria-label={t.common.more}
            value={opened ?? ""}
            onChange={(event) => {
                const action = event.target.value;
                if (
                    action === "rename" ||
                    action === "archive" ||
                    action === "delete" ||
                    action === "remix"
                )
                    onOpen(action);
            }}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-canvas)] px-2 py-1 text-sm"
        >
            <option value="">{t.common.more}</option>
            <option value="rename">{t.common.rename}</option>
            <option value="archive">
                {archivedAt ? t.workspace.unarchiveProjectAction : t.common.archive}
            </option>
            <option value="delete">{t.common.delete}</option>
            <option value="remix" disabled={!versionId}>
                {t.workspace.ownerRemixAction}
            </option>
        </select>
    );
}

function useExportMutation(projectId: string) {
    return useMutation({
        mutationFn: (id: string) =>
            apiDownload(
                `/api/v1/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(id)}/export`,
                { method: "POST" },
            ),
    });
}

function ToolbarActions(props: {
    context: ProjectContext;
    opened: ProjectDialog | null;
    onOpen: (dialog: ProjectDialog | null) => void;
}) {
    const { context, opened, onOpen } = props;
    const { t, locale } = useI18n();
    const { setLocale } = useSession();
    const { snapshot } = context;
    const versionId = context.versionId ?? snapshot.currentVersionId;
    const exported = useExportMutation(snapshot.id);
    const adminLabel = snapshot.appAdmin.hasAdmin
        ? t.workspace.adminReset
        : t.workspace.adminInitialize;
    return (
        <div className="flex flex-wrap items-center gap-1">
            {snapshot.appAdmin.authEnabled ? (
                <Button variant="secondary" onClick={() => onOpen("admin")}>
                    {adminLabel}
                </Button>
            ) : null}
            <Button variant="secondary" onClick={() => onOpen("share")}>
                {t.common.share}
            </Button>
            <Button
                variant="secondary"
                disabled={!versionId || exported.isPending}
                onClick={() => versionId && exported.mutate(versionId)}
            >
                {t.common.export}
            </Button>
            <MoreActionsSelect
                archivedAt={snapshot.archivedAt}
                versionId={versionId}
                opened={opened}
                onOpen={onOpen}
            />
            <Button
                variant="secondary"
                data-testid="locale-toggle"
                onClick={() => void setLocale(locale === "zh-CN" ? "en-US" : "zh-CN")}
            >
                {t.common.switchLanguage}
            </Button>
            {exported.isError ? (
                <p role="alert">{t.errors[errorCode(exported.error) ?? "INTERNAL_ERROR"]}</p>
            ) : null}
        </div>
    );
}

function ToolbarDialog({
    dialog,
    context,
    close,
}: {
    dialog: ProjectDialog | null;
    context: ProjectContext;
    close: () => void;
}) {
    const { snapshot, versionId } = context;
    if (dialog === "share") {
        return (
            <ShareDialog
                projectId={snapshot.id}
                versionId={snapshot.currentVersionId}
                onClose={close}
            />
        );
    }
    if (dialog === "admin") {
        return (
            <AdminDialog
                projectId={snapshot.id}
                reset={snapshot.appAdmin.hasAdmin}
                onClose={close}
            />
        );
    }
    return dialog ? (
        <ProjectActionDialog
            key={dialog}
            action={dialog}
            context={{
                snapshot,
                versionId: versionId ?? snapshot.currentVersionId,
            }}
            close={close}
        />
    ) : null;
}

export function WorkspaceTopBar({
    context,
    onViewVersion,
}: {
    context: ProjectContext;
    onViewVersion: (id: string | null) => void;
}) {
    const { t } = useI18n();
    const [dialog, setDialog] = useState<ProjectDialog | null>(null);
    const { snapshot } = context;
    return (
        <header className="flex min-h-[52px] flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Link to="/" className="text-sm hover:underline">
                    {t.common.backHome}
                </Link>
                <h1 data-testid="workspace-title" className="truncate font-semibold">
                    {snapshot.name}
                </h1>
                {snapshot.currentVersionNumber ? (
                    <Badge tone="accent">V{snapshot.currentVersionNumber}</Badge>
                ) : null}
                <VersionPicker context={context} onViewVersion={onViewVersion} />
            </div>
            <ToolbarActions
                context={context}
                opened={dialog === "share" || dialog === "admin" ? null : dialog}
                onOpen={setDialog}
            />
            <ToolbarDialog dialog={dialog} context={context} close={() => setDialog(null)} />
        </header>
    );
}
