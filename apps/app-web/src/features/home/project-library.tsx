import { useEffect, useState, type ReactNode } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { FolderKanban, MoreHorizontal, Search } from "lucide-react";
import { projectSummarySchema, type ProjectView } from "@app-builder/contracts";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { Dropdown, DropdownItem } from "../../components/ui/dropdown.js";
import { EmptyState } from "../../components/ui/empty-state.js";
import { Modal } from "../../components/ui/modal.js";
import { Tabs } from "../../components/ui/tabs.js";
import { useI18n } from "../../i18n/i18n-context.js";
import { apiRequest } from "../../lib/api-client.js";
import { errorCode } from "../../lib/error-messages.js";
import { useSession } from "../session/session-context.js";

type Project = ReturnType<typeof projectSummarySchema.parse>;
type ProjectAction = "rename" | "archive" | "unarchive" | "delete" | "restore";

function useProjectLibrary(view: ProjectView, search: string) {
    const { status, session } = useSession();
    const client = useQueryClient();
    const list = useInfiniteQuery({
        queryKey: ["projects", session?.workspace.id, view, search.trim()],
        enabled: status === "ready",
        initialPageParam: "",
        queryFn: ({ pageParam, signal }) => {
            const params = new URLSearchParams({ view, q: search.trim() });
            if (pageParam) params.set("cursor", pageParam);
            return apiRequest(`/api/v1/projects?${params}`, {
                signal,
                schema: projectSummarySchema.array(),
            });
        },
        getNextPageParam: (page) => page.meta?.nextCursor || undefined,
    });
    const mutation = useMutation({
        mutationFn: ({
            id,
            action,
            name,
        }: {
            id: string;
            action: ProjectAction;
            name?: string;
        }) => {
            const url = `/api/v1/projects/${encodeURIComponent(id)}`;
            if (action === "restore") {
                return apiRequest(`${url}/restore-trash`, { method: "POST" });
            }
            if (action === "delete") {
                return apiRequest(url, { method: "DELETE" });
            }
            return apiRequest(url, {
                method: "PATCH",
                body: action === "rename" ? { name } : { archived: action === "archive" },
            });
        },
        onSuccess: () => client.invalidateQueries({ queryKey: ["projects"] }),
    });
    return { list, mutation, status };
}

function ProjectCardActions({
    trashed,
    archived,
    onAction,
}: {
    trashed: boolean;
    archived: boolean;
    onAction: (action: ProjectAction) => void;
}) {
    const { t } = useI18n();
    if (trashed) {
        return (
            <Button variant="secondary" size="xs" onClick={() => onAction("restore")}>
                {t.home.restoreProject}
            </Button>
        );
    }
    return (
        <Dropdown
            trigger={<MoreHorizontal className="h-4 w-4 text-[var(--text-muted)]" />}
            triggerLabel={t.common.more}
            triggerClassName="h-7 w-7 border-transparent bg-transparent px-0 shadow-none hover:border-transparent hover:bg-[var(--bg-subtle)]"
        >
            <DropdownItem onSelect={() => onAction("rename")}>{t.common.rename}</DropdownItem>
            <DropdownItem onSelect={() => onAction(archived ? "unarchive" : "archive")}>
                {archived ? t.common.restore : t.common.archive}
            </DropdownItem>
            <DropdownItem danger onSelect={() => onAction("delete")}>
                {t.common.delete}
            </DropdownItem>
        </Dropdown>
    );
}

function ProjectMetadata({ project }: { project: Project }) {
    const { t } = useI18n();
    const days = project.purgeAfter
        ? Math.max(0, Math.ceil((Date.parse(project.purgeAfter) - Date.now()) / 86_400_000))
        : null;
    return (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-[var(--text-muted)]">
            {project.currentVersionNumber ? (
                <span className="font-mono text-[11px] font-medium text-[var(--text-secondary)]">
                    V{project.currentVersionNumber}
                </span>
            ) : null}
            {project.activeOperation ? (
                <Badge
                    tone={
                        project.activeOperation.status === "waiting_for_user" ? "warning" : "info"
                    }
                >
                    {project.activeOperation.status === "waiting_for_user"
                        ? t.workspace.statusWaitingForUser
                        : t.home.projectStatusBuilding}
                </Badge>
            ) : null}
            {project.hasActiveShare ? <Badge tone="accent">{t.common.share}</Badge> : null}
            {days !== null ? (
                <span>
                    {t.common.remainingDaysLabel} {days}
                </span>
            ) : null}
        </div>
    );
}

function ProjectCard({
    project,
    onAction,
    editor,
}: {
    project: Project;
    editor?: ReactNode;
    onAction: (action: ProjectAction) => void;
}) {
    return (
        <article className="group flex min-w-0 flex-col rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 shadow-xs transition-all hover:border-[var(--border-strong)]">
            {project.thumbnailUrl && !project.deletedAt ? (
                <img
                    src={project.thumbnailUrl}
                    alt=""
                    loading="lazy"
                    className="mb-3 aspect-video w-full rounded-lg border border-[var(--border-default)] object-cover"
                />
            ) : null}
            <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                    {editor ??
                        (project.deletedAt ? (
                            <h3 className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                                {project.name}
                            </h3>
                        ) : (
                            <Link
                                className="block truncate text-[13px] font-medium text-[var(--text-primary)] transition-colors group-hover:text-[var(--accent)]"
                                to={`/projects/${encodeURIComponent(project.id)}`}
                            >
                                {project.name}
                            </Link>
                        ))}
                    <ProjectMetadata project={project} />
                </div>
                <ProjectCardActions
                    trashed={!!project.deletedAt}
                    archived={!!project.archivedAt}
                    onAction={onAction}
                />
            </div>
        </article>
    );
}

function LibraryHeader({
    view,
    changeView,
    search,
    changeSearch,
}: {
    view: ProjectView;
    changeView: (value: ProjectView) => void;
    search: string;
    changeSearch: (value: string) => void;
}) {
    const { t } = useI18n();
    return (
        <div className="flex flex-col gap-3 border-b border-[var(--border-default)] pb-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-4">
                <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
                    {t.home.projectsTitle}
                </h2>
                <Tabs
                    ariaLabel={t.home.projectsTitle}
                    active={view}
                    onSelect={changeView}
                    className="px-0"
                    items={[
                        { id: "home", label: t.home.viewRecent },
                        { id: "archived", label: t.home.viewArchived },
                        { id: "trashed", label: t.home.viewTrash },
                    ]}
                />
            </div>
            <div className="relative w-full sm:w-60">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                    type="search"
                    value={search}
                    maxLength={120}
                    aria-label={t.common.searchPlaceholder}
                    placeholder={t.common.searchPlaceholder}
                    onChange={(event) => changeSearch(event.target.value)}
                    className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] pl-8 pr-3 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] shadow-xs transition-colors focus:border-[var(--accent)] focus:outline-none"
                />
            </div>
        </div>
    );
}

interface Selection {
    project: Project;
    action: ProjectAction;
}

interface ProjectActionProps {
    selection: Selection;
    mutation: ReturnType<typeof useProjectLibrary>["mutation"];
    close: () => void;
}

function ProjectActionForm({ selection, mutation, close }: ProjectActionProps) {
    const { t } = useI18n();
    const [name, setName] = useState(selection.project.name);
    const { action, project } = selection;
    return (
        <form
            className="space-y-2.5"
            onSubmit={(event) => {
                event.preventDefault();
                if (!mutation.isPending) {
                    mutation.mutate(
                        { id: project.id, action, name: name.trim() },
                        { onSuccess: close },
                    );
                }
            }}
        >
            {action === "rename" ? (
                <input
                    value={name}
                    aria-label={t.home.renameProject}
                    required
                    maxLength={120}
                    onChange={(event) => setName(event.target.value)}
                    className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
                />
            ) : null}
            {mutation.isError ? (
                <p role="alert" className="text-xs text-[var(--danger)]">
                    {t.errors[errorCode(mutation.error) ?? "INTERNAL_ERROR"]}
                </p>
            ) : null}
            <div className="flex items-center gap-2">
                <Button
                    type="submit"
                    size="xs"
                    variant={action === "delete" ? "danger" : "primary"}
                    disabled={mutation.isPending || (action === "rename" && !name.trim())}
                >
                    {action === "rename" ? t.common.save : t.common.confirm}
                </Button>
                {action === "rename" ? (
                    <Button variant="ghost" size="xs" onClick={close}>
                        {t.common.cancel}
                    </Button>
                ) : null}
            </div>
        </form>
    );
}

function ProjectActionDialog({ selection, mutation, close }: ProjectActionProps) {
    const { t } = useI18n();
    const { action, project } = selection;
    const titles = {
        rename: t.home.renameProject,
        archive: t.home.archiveProject,
        unarchive: t.home.restoreProject,
        delete: t.home.deleteConfirmTitle,
        restore: t.home.restoreProject,
    };
    return (
        <Modal
            open
            onClose={close}
            closeLabel={t.common.close}
            title={titles[action]}
            danger={action === "delete"}
            description={action === "delete" ? t.home.deleteConfirmBody : project.name}
        >
            <ProjectActionForm selection={selection} mutation={mutation} close={close} />
        </Modal>
    );
}

function LibraryFeedback({
    list,
    view,
}: {
    list: ReturnType<typeof useProjectLibrary>["list"];
    view: ProjectView;
}) {
    const { t } = useI18n();
    if (list.isPending) {
        return (
            <p role="status" className="py-6 text-center text-xs text-[var(--text-muted)]">
                {t.common.loading}
            </p>
        );
    }
    if (list.isError) {
        return (
            <div
                role="alert"
                className="flex items-center justify-between rounded-xl border border-red-200 bg-red-50/50 px-4 py-3 text-xs text-[var(--danger)]"
            >
                <p>{t.errors[errorCode(list.error) ?? "INTERNAL_ERROR"]}</p>
                <Button variant="secondary" size="xs" onClick={() => void list.refetch()}>
                    {t.common.retry}
                </Button>
            </div>
        );
    }
    if (list.data?.pages[0]?.data.length === 0) {
        return (
            <div className="rounded-xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)]/70">
                <EmptyState
                    icon={<FolderKanban className="h-5 w-5" />}
                    title={view === "trashed" ? t.home.emptyTrashTitle : t.home.emptyProjectsTitle}
                    description={
                        view === "trashed" ? t.home.trashRetentionNotice : t.home.emptyProjectsBody
                    }
                    className="py-10"
                />
            </div>
        );
    }
    return null;
}

export function ProjectLibrary({ onDelivered }: { onDelivered: () => void }) {
    const [view, setView] = useState<ProjectView>("home");
    const [search, setSearch] = useState("");
    const [selection, setSelection] = useState<Selection | null>(null);
    const { list, mutation, status } = useProjectLibrary(view, search);
    const delivered = list.data?.pages.some((page) =>
        page.data.some((project) => !!project.currentVersionNumber),
    );
    useEffect(() => {
        if (delivered) onDelivered();
    }, [delivered, onDelivered]);
    if (status !== "ready") return null;
    return (
        <section className="space-y-4 border-t border-[var(--border-default)] pt-6">
            <LibraryHeader
                view={view}
                changeView={setView}
                search={search}
                changeSearch={setSearch}
            />
            <LibraryFeedback list={list} view={view} />
            <LibraryGrid
                list={list}
                selection={selection}
                mutation={mutation}
                setSelection={setSelection}
            />
            {selection && selection.action !== "rename" ? (
                <ProjectActionDialog
                    selection={selection}
                    mutation={mutation}
                    close={() => setSelection(null)}
                />
            ) : null}
        </section>
    );
}

function LibraryGrid(props: {
    list: ReturnType<typeof useProjectLibrary>["list"];
    selection: Selection | null;
    mutation: ProjectActionProps["mutation"];
    setSelection: (selection: Selection | null) => void;
}) {
    const { list, selection, mutation, setSelection } = props;
    const { t } = useI18n();
    const projects = list.data?.pages.flatMap((page) => page.data) ?? [];
    if (projects.length === 0) return null;
    const renderEditor = (project: Project) =>
        selection?.action === "rename" && selection.project.id === project.id ? (
            <ProjectActionForm
                selection={selection}
                mutation={mutation}
                close={() => setSelection(null)}
            />
        ) : undefined;
    return (
        <>
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {projects.map((project) => (
                    <ProjectCard
                        key={project.id}
                        project={project}
                        editor={renderEditor(project)}
                        onAction={(action) => {
                            mutation.reset();
                            setSelection({ project, action });
                        }}
                    />
                ))}
            </div>
            {list.hasNextPage ? (
                <div className="flex justify-center pt-2">
                    <Button
                        variant="secondary"
                        size="sm"
                        disabled={list.isFetchingNextPage}
                        onClick={() => void list.fetchNextPage()}
                    >
                        {list.isFetchingNextPage ? t.common.loading : t.home.loadMore}
                    </Button>
                </div>
            ) : null}
        </>
    );
}
