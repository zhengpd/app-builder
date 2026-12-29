import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { ArrowLeft, BookOpen, Download, Globe, MoreHorizontal, Share2, Shield } from "lucide-react";
import {
    versionSummaryDtoSchema,
    type projectWorkspaceSnapshotSchema,
} from "@app-builder/contracts";
import { Button } from "../../../components/ui/button.js";
import { Dropdown, DropdownItem } from "../../../components/ui/dropdown.js";
import { Modal } from "../../../components/ui/modal.js";
import { Select } from "../../../components/ui/select.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { apiRequest } from "../../../lib/api-client.js";
import { apiDownload } from "../../../lib/api-transfer.js";
import { errorCode } from "../../../lib/error-messages.js";
import { queryKeys } from "../../../lib/query-keys.js";
import { randomUuid } from "../../../lib/uuid.js";
import { useSession } from "../../session/session-context.js";
import { AdminDialog } from "../modals/admin-dialog.js";
import { ProjectConventionsDrawer } from "../modals/project-conventions-drawer.js";
import { ShareDialog } from "../modals/share-dialog.js";

type ProjectSnapshot = ReturnType<typeof projectWorkspaceSnapshotSchema.parse>;
type ProjectAction = "rename" | "archive" | "delete" | "remix";
type ProjectDialog = ProjectAction | "share" | "admin" | "conventions";

interface ProjectContext {
    snapshot: ProjectSnapshot;
    versionId: string | null;
}

function useProjectAction({ snapshot, versionId }: ProjectContext, close: () => void) {
    const client = useQueryClient();
    const navigate = useNavigate();
    const key = useRef(randomUuid());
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

function ProjectActionButtons({
    action,
    pending,
    close,
}: {
    action: ProjectAction;
    pending: boolean;
    close: () => void;
}) {
    const { t } = useI18n();
    return (
        <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" size="sm" disabled={pending} onClick={close}>
                {t.common.cancel}
            </Button>
            <Button
                type="submit"
                size="sm"
                variant={action === "delete" ? "danger" : "primary"}
                disabled={pending}
            >
                {pending ? t.common.loading : t.common.confirm}
            </Button>
        </div>
    );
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
                        className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs"
                    />
                ) : null}
                {mutation.isError ? (
                    <p role="alert" className="text-xs text-[var(--danger)]">
                        {t.errors[errorCode(mutation.error) ?? "INTERNAL_ERROR"]}
                    </p>
                ) : null}
                <ProjectActionButtons action={action} pending={mutation.isPending} close={close} />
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
    if (!snapshot.currentVersionId) return null;
    const latestLabel = snapshot.currentVersionNumber
        ? `V${snapshot.currentVersionNumber}`
        : t.workspace.composerBackToLatest;
    const options = [
        { value: "", label: latestLabel },
        ...(versions.data
            ?.filter((version) => !version.isCurrent)
            .map((version) => ({
                value: version.id,
                label: `V${version.versionNumber} · ${version.summary}`,
            })) ?? []),
    ];
    return (
        <Select
            ariaLabel={t.versions.versionDropdownLabel}
            value={versionId ?? ""}
            onValueChange={(next) => onViewVersion(next || null)}
            options={options}
            size="sm"
            className="max-w-44 rounded-full border-transparent bg-[var(--bg-subtle)] px-2.5 font-mono text-xs shadow-none hover:border-[var(--border-default)]"
            popupClassName="min-w-48"
        />
    );
}

function MoreActionsMenu({
    archivedAt,
    versionId,
    onOpen,
}: {
    archivedAt: string | null;
    versionId: string | null;
    onOpen: (dialog: ProjectDialog) => void;
}) {
    const { t } = useI18n();
    return (
        <Dropdown
            trigger={<MoreHorizontal className="h-4 w-4" />}
            triggerLabel={t.common.more}
            triggerClassName="h-8 w-8 px-0"
        >
            <DropdownItem onSelect={() => onOpen("rename")}>{t.common.rename}</DropdownItem>
            <DropdownItem onSelect={() => onOpen("archive")}>
                {archivedAt ? t.workspace.unarchiveProjectAction : t.common.archive}
            </DropdownItem>
            <DropdownItem disabled={!versionId} onSelect={() => onOpen("remix")}>
                {t.workspace.ownerRemixAction}
            </DropdownItem>
            <DropdownItem danger onSelect={() => onOpen("delete")}>
                {t.common.delete}
            </DropdownItem>
        </Dropdown>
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

function LocaleToggleButton() {
    const { t, locale } = useI18n();
    const { setLocale } = useSession();
    return (
        <Button
            variant="ghost"
            size="sm"
            data-testid="locale-toggle"
            onClick={() => void setLocale(locale === "zh-CN" ? "en-US" : "zh-CN")}
            className="px-2.5 text-xs"
        >
            <Globe className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span>{t.common.switchLanguage}</span>
        </Button>
    );
}

function ConventionsButton({ onOpen }: { onOpen: (dialog: ProjectDialog) => void }) {
    const { t } = useI18n();
    return (
        <Button
            variant="secondary"
            size="sm"
            data-testid="open-conventions-drawer"
            onClick={() => onOpen("conventions")}
        >
            <BookOpen className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span>{t.workspace.conventionsButton}</span>
        </Button>
    );
}

function ToolbarActions(props: {
    context: ProjectContext;
    onOpen: (dialog: ProjectDialog) => void;
}) {
    const { context, onOpen } = props;
    const { t } = useI18n();
    const { snapshot } = context;
    const versionId = context.versionId ?? snapshot.currentVersionId;
    const exported = useExportMutation(snapshot.id);
    const adminLabel = snapshot.appAdmin.hasAdmin
        ? t.workspace.adminReset
        : t.workspace.adminInitialize;
    return (
        <div className="flex flex-wrap items-center gap-1.5">
            {snapshot.appAdmin.authEnabled ? (
                <Button variant="secondary" size="sm" onClick={() => onOpen("admin")}>
                    <Shield className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span>{adminLabel}</span>
                </Button>
            ) : null}
            <ConventionsButton onOpen={onOpen} />
            <Button variant="secondary" size="sm" onClick={() => onOpen("share")}>
                <Share2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>{t.common.share}</span>
            </Button>
            <Button
                variant="secondary"
                size="sm"
                disabled={!versionId || exported.isPending}
                onClick={() => versionId && exported.mutate(versionId)}
            >
                <Download className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>{t.common.export}</span>
            </Button>
            <MoreActionsMenu
                archivedAt={snapshot.archivedAt}
                versionId={versionId}
                onOpen={onOpen}
            />
            <LocaleToggleButton />
            {exported.isError ? (
                <p role="alert" className="text-xs text-[var(--danger)]">
                    {t.errors[errorCode(exported.error) ?? "INTERNAL_ERROR"]}
                </p>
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
    if (dialog === "conventions") {
        return (
            <ProjectConventionsDrawer key={snapshot.id} projectId={snapshot.id} onClose={close} />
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
        <header className="flex min-h-[52px] flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5">
            <div className="flex min-w-0 items-center gap-2">
                <Link
                    to="/"
                    aria-label={t.common.backHome}
                    title={t.common.backHome}
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                    <ArrowLeft className="h-4 w-4" />
                </Link>
                <h1
                    data-testid="workspace-title"
                    className="truncate text-sm font-semibold text-[var(--text-primary)]"
                >
                    {snapshot.name}
                </h1>
                <VersionPicker context={context} onViewVersion={onViewVersion} />
            </div>
            <ToolbarActions context={context} onOpen={setDialog} />
            <ToolbarDialog dialog={dialog} context={context} close={() => setDialog(null)} />
        </header>
    );
}
