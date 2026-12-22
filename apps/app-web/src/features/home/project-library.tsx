import { useEffect, useState, type ReactNode } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { projectSummarySchema, type ProjectView } from "@app-builder/contracts";
import { Button } from "../../components/ui/button.js";
import { Modal } from "../../components/ui/modal.js";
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
    return (
        <div className="flex flex-wrap gap-1">
            {trashed ? (
                <Button variant="ghost" onClick={() => onAction("restore")}>
                    {t.home.restoreProject}
                </Button>
            ) : (
                <>
                    <Button variant="ghost" onClick={() => onAction("rename")}>
                        {t.common.rename}
                    </Button>
                    <Button
                        variant="ghost"
                        onClick={() => onAction(archived ? "unarchive" : "archive")}
                    >
                        {archived ? t.common.restore : t.common.archive}
                    </Button>
                    <Button variant="ghost" onClick={() => onAction("delete")}>
                        {t.common.delete}
                    </Button>
                </>
            )}
        </div>
    );
}

function ProjectMetadata({ project }: { project: Project }) {
    const { t } = useI18n();
    const days = project.purgeAfter
        ? Math.max(0, Math.ceil((Date.parse(project.purgeAfter) - Date.now()) / 86_400_000))
        : null;
    return (
        <p className="flex flex-wrap gap-2 text-xs text-[var(--text-secondary)]">
            {project.currentVersionNumber ? <span>V{project.currentVersionNumber}</span> : null}
            {project.activeOperation ? (
                <span>
                    {project.activeOperation.status === "waiting_for_user"
                        ? t.workspace.statusWaitingForUser
                        : t.home.projectStatusBuilding}
                </span>
            ) : null}
            {project.hasActiveShare ? <span>{t.common.share}</span> : null}
            {days !== null ? (
                <span>
                    {t.common.remainingDaysLabel} {days}
                </span>
            ) : null}
        </p>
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
        <article className="min-w-0 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 space-y-2">
            {project.thumbnailUrl && !project.deletedAt ? (
                <img
                    src={project.thumbnailUrl}
                    alt=""
                    loading="lazy"
                    className="aspect-video w-full rounded object-cover"
                />
            ) : null}
            {editor ??
                (project.deletedAt ? (
                    <h3>{project.name}</h3>
                ) : (
                    <Link
                        className="font-medium break-words hover:underline"
                        to={`/projects/${encodeURIComponent(project.id)}`}
                    >
                        {project.name}
                    </Link>
                ))}
            <ProjectMetadata project={project} />
            <ProjectCardActions
                trashed={!!project.deletedAt}
                archived={!!project.archivedAt}
                onAction={onAction}
            />
        </article>
    );
}

function LibraryFilters({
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
    const views = {
        home: t.home.viewRecent,
        archived: t.home.viewArchived,
        trashed: t.home.viewTrash,
    };
    return (
        <div className="flex flex-wrap gap-2">
            {(Object.keys(views) as ProjectView[]).map((key) => (
                <Button
                    key={key}
                    variant={key === view ? "primary" : "secondary"}
                    aria-pressed={key === view}
                    onClick={() => changeView(key)}
                >
                    {views[key]}
                </Button>
            ))}
            <input
                type="search"
                value={search}
                maxLength={120}
                aria-label={t.common.searchPlaceholder}
                placeholder={t.common.searchPlaceholder}
                onChange={(event) => changeSearch(event.target.value)}
                className="min-w-0 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 text-sm"
            />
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
            className="space-y-3"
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
                    className="w-full rounded-lg border border-[var(--border-default)] px-3 py-2"
                />
            ) : null}
            {mutation.isError ? (
                <p role="alert">{t.errors[errorCode(mutation.error) ?? "INTERNAL_ERROR"]}</p>
            ) : null}
            <Button
                type="submit"
                variant={action === "delete" ? "danger" : "primary"}
                disabled={mutation.isPending || (action === "rename" && !name.trim())}
            >
                {action === "rename" ? t.common.save : t.common.confirm}
            </Button>
            {action === "rename" ? (
                <Button variant="ghost" onClick={close}>
                    {t.common.cancel}
                </Button>
            ) : null}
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
    return (
        <>
            {list.isPending ? <p role="status">{t.common.loading}</p> : null}
            {list.isError ? (
                <div role="alert">
                    <p>{t.errors[errorCode(list.error) ?? "INTERNAL_ERROR"]}</p>
                    <Button variant="secondary" onClick={() => void list.refetch()}>
                        {t.common.retry}
                    </Button>
                </div>
            ) : null}
            {list.data?.pages[0]?.data.length === 0 ? (
                <p>{view === "trashed" ? t.home.emptyTrashTitle : t.home.emptyProjectsTitle}</p>
            ) : null}
        </>
    );
}

export function ProjectLibrary({ onDelivered }: { onDelivered: () => void }) {
    const { t } = useI18n();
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
    if (status !== "ready") {
        return null;
    }
    return (
        <section className="mt-10 space-y-4">
            <h2 className="text-lg font-semibold">{t.home.projectsTitle}</h2>
            <LibraryFilters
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

function LibraryGrid({
    list,
    selection,
    mutation,
    setSelection,
}: {
    list: ReturnType<typeof useProjectLibrary>["list"];
    selection: Selection | null;
    mutation: ProjectActionProps["mutation"];
    setSelection: (selection: Selection | null) => void;
}) {
    const { t } = useI18n();
    const projects = list.data?.pages.flatMap((page) => page.data) ?? [];
    return (
        <>
            <div className="grid gap-3 sm:grid-cols-2">
                {projects.map((project) => (
                    <ProjectCard
                        key={project.id}
                        project={project}
                        editor={
                            selection?.action === "rename" &&
                            selection.project.id === project.id ? (
                                <ProjectActionForm
                                    selection={selection}
                                    mutation={mutation}
                                    close={() => setSelection(null)}
                                />
                            ) : undefined
                        }
                        onAction={(action) => {
                            mutation.reset();
                            setSelection({ project, action });
                        }}
                    />
                ))}
            </div>
            {list.hasNextPage ? (
                <Button
                    variant="secondary"
                    disabled={list.isFetchingNextPage}
                    onClick={() => void list.fetchNextPage()}
                >
                    {list.isFetchingNextPage ? t.common.loading : t.home.loadMore}
                </Button>
            ) : null}
        </>
    );
}
