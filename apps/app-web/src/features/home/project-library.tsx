import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { FolderOpen, Layers, MoreHorizontal, Search, Trash2 } from "lucide-react";
import { projectSummarySchema, type ProjectView } from "@app-builder/contracts";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { EmptyState } from "../../components/ui/empty-state.js";
import { Modal } from "../../components/ui/modal.js";
import { useI18n } from "../../i18n/i18n-context.js";
import { apiRequest } from "../../lib/api-client.js";
import { cn } from "../../lib/cn.js";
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
            if (action === "restore") return apiRequest(`${url}/restore-trash`, { method: "POST" });
            if (action === "delete") return apiRequest(url, { method: "DELETE" });
            return apiRequest(url, {
                method: "PATCH",
                body: action === "rename" ? { name } : { archived: action === "archive" },
            });
        },
        onSuccess: () => client.invalidateQueries({ queryKey: ["projects"] }),
    });
    return { list, mutation, status };
}

function useDismissOnOutside(
    open: boolean,
    ref: RefObject<HTMLDivElement | null>,
    close: () => void,
) {
    useEffect(() => {
        if (!open) return;
        const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && close();
        const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
        document.addEventListener("mousedown", onDown);
        document.addEventListener("keydown", onKey);
        return () => {
            document.removeEventListener("mousedown", onDown);
            document.removeEventListener("keydown", onKey);
        };
    }, [open, ref, close]);
}

function MenuPopover({
    archived,
    onSelect,
}: {
    archived: boolean;
    onSelect: (a: ProjectAction) => void;
}) {
    const { t } = useI18n();
    const items: Array<{ action: ProjectAction; label: string; danger?: boolean }> = [
        { action: "rename", label: t.common.rename },
        {
            action: archived ? "unarchive" : "archive",
            label: archived ? t.common.restore : t.common.archive,
        },
        { action: "delete", label: t.common.delete, danger: true },
    ];
    return (
        <div
            role="menu"
            className="absolute right-0 z-20 mt-1 w-36 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] py-1 shadow-md"
        >
            {items.map(({ action, label, danger }) => (
                <button
                    key={action}
                    type="button"
                    role="menuitem"
                    onClick={() => onSelect(action)}
                    className={cn(
                        "block w-full px-3 py-1.5 text-left text-xs cursor-pointer",
                        danger
                            ? "text-[var(--danger)] hover:bg-red-50"
                            : "text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]",
                    )}
                >
                    {label}
                </button>
            ))}
        </div>
    );
}

interface CardMenuProps {
    trashed: boolean;
    archived: boolean;
    onAction: (action: ProjectAction) => void;
}

function ProjectCardMenu({ trashed, archived, onAction }: CardMenuProps) {
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    const ref = useRef<HTMLDivElement>(null);
    useDismissOnOutside(open, ref, () => setOpen(false));
    if (trashed)
        return (
            <Button
                variant="ghost"
                className="shrink-0 px-2 py-1 text-xs"
                onClick={() => onAction("restore")}
            >
                {t.home.restoreProject}
            </Button>
        );
    const select = (action: ProjectAction) => {
        setOpen(false);
        onAction(action);
    };
    return (
        <div ref={ref} className="relative shrink-0">
            <button
                type="button"
                aria-label={t.common.actionsMenuLabel}
                aria-haspopup="menu"
                aria-expanded={open}
                onClick={() => setOpen((prev) => !prev)}
                className="rounded-md p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
            >
                <MoreHorizontal aria-hidden="true" className="h-4 w-4" />
            </button>
            {open ? <MenuPopover archived={archived} onSelect={select} /> : null}
        </div>
    );
}

function ProjectMetadata({ project }: { project: Project }) {
    const { t } = useI18n();
    const days = project.purgeAfter
        ? Math.max(0, Math.ceil((Date.parse(project.purgeAfter) - Date.now()) / 86_400_000))
        : null;
    const waiting = project.activeOperation?.status === "waiting_for_user";
    return (
        <div className="flex flex-wrap items-center gap-1.5">
            {project.currentVersionNumber ? (
                <Badge tone="neutral">V{project.currentVersionNumber}</Badge>
            ) : null}
            {project.activeOperation ? (
                <Badge tone={waiting ? "warning" : "info"}>
                    {waiting ? t.workspace.statusWaitingForUser : t.home.projectStatusBuilding}
                </Badge>
            ) : null}
            {project.hasActiveShare ? <Badge tone="accent">{t.common.share}</Badge> : null}
            {days !== null ? (
                <Badge tone="danger">
                    {t.common.remainingDaysLabel} {days}
                </Badge>
            ) : null}
        </div>
    );
}

interface ProjectCardProps {
    project: Project;
    editor?: ReactNode;
    onAction: (action: ProjectAction) => void;
}

function ProjectCard({ project, onAction, editor }: ProjectCardProps) {
    const trashed = !!project.deletedAt;
    return (
        <article className="flex min-w-0 flex-col rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-xs transition-colors hover:border-[var(--border-strong)]">
            <div className="overflow-hidden rounded-t-xl border-b border-[var(--border-default)]">
                {project.thumbnailUrl && !trashed ? (
                    <img
                        src={project.thumbnailUrl}
                        alt=""
                        loading="lazy"
                        className="aspect-video w-full object-cover"
                    />
                ) : (
                    <div className="flex aspect-video w-full items-center justify-center bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                        <Layers aria-hidden="true" className="h-7 w-7 opacity-40" />
                    </div>
                )}
            </div>
            <div className="flex flex-1 flex-col gap-2.5 p-3.5">
                <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                        {editor ??
                            (trashed ? (
                                <h3 className="truncate text-sm font-medium text-[var(--text-primary)]">
                                    {project.name}
                                </h3>
                            ) : (
                                <Link
                                    className="block truncate text-sm font-medium text-[var(--text-primary)] hover:text-[var(--accent)] hover:underline"
                                    to={`/projects/${encodeURIComponent(project.id)}`}
                                >
                                    {project.name}
                                </Link>
                            ))}
                    </div>
                    {!editor ? (
                        <ProjectCardMenu
                            trashed={trashed}
                            archived={!!project.archivedAt}
                            onAction={onAction}
                        />
                    ) : null}
                </div>
                <ProjectMetadata project={project} />
            </div>
        </article>
    );
}

interface LibraryHeaderProps {
    view: ProjectView;
    changeView: (value: ProjectView) => void;
    search: string;
    changeSearch: (value: string) => void;
}

function ViewTabs({ view, changeView }: Pick<LibraryHeaderProps, "view" | "changeView">) {
    const { t } = useI18n();
    const views = {
        home: t.home.viewRecent,
        archived: t.home.viewArchived,
        trashed: t.home.viewTrash,
    };
    return (
        <div role="group" className="inline-flex items-center rounded-lg bg-[var(--bg-subtle)] p-1">
            {(Object.keys(views) as ProjectView[]).map((key) => (
                <button
                    key={key}
                    type="button"
                    aria-pressed={key === view}
                    onClick={() => changeView(key)}
                    className={cn(
                        "rounded-md px-3 py-1 text-xs font-medium transition-all cursor-pointer",
                        key === view
                            ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
                    )}
                >
                    {views[key]}
                </button>
            ))}
        </div>
    );
}

function LibraryHeader({ view, changeView, search, changeSearch }: LibraryHeaderProps) {
    const { t } = useI18n();
    return (
        <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
                <h2 className="text-base font-semibold text-[var(--text-primary)]">
                    {t.home.projectsTitle}
                </h2>
                <ViewTabs view={view} changeView={changeView} />
            </div>
            <div className="relative w-full sm:w-64">
                <Search
                    aria-hidden="true"
                    className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]"
                />
                <input
                    type="search"
                    value={search}
                    maxLength={120}
                    aria-label={t.common.searchPlaceholder}
                    placeholder={t.common.searchPlaceholder}
                    onChange={(event) => changeSearch(event.target.value)}
                    className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] py-1.5 pl-9 pr-3 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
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
    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (!mutation.isPending)
            mutation.mutate({ id: project.id, action, name: name.trim() }, { onSuccess: close });
    };
    const isRename = action === "rename";
    return (
        <form className="space-y-3" onSubmit={submit}>
            {isRename ? (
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
                disabled={mutation.isPending || (isRename && !name.trim())}
            >
                {isRename ? t.common.save : t.common.confirm}
            </Button>
            {isRename ? (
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
    const title =
        action === "delete"
            ? t.home.deleteConfirmTitle
            : action === "archive"
              ? t.home.archiveProject
              : t.home.restoreProject;
    return (
        <Modal
            open
            onClose={close}
            closeLabel={t.common.close}
            title={title}
            danger={action === "delete"}
            description={action === "delete" ? t.home.deleteConfirmBody : project.name}
        >
            <ProjectActionForm selection={selection} mutation={mutation} close={close} />
        </Modal>
    );
}

type ProjectList = ReturnType<typeof useProjectLibrary>["list"];

function LibraryFeedback({ list, view }: { list: ProjectList; view: ProjectView }) {
    const { t } = useI18n();
    const isTrashed = view === "trashed";
    const EmptyIcon = isTrashed ? Trash2 : FolderOpen;
    const isEmpty = list.data?.pages[0]?.data.length === 0;
    if (list.isPending)
        return (
            <p role="status" className="text-sm text-[var(--text-secondary)]">
                {t.common.loading}
            </p>
        );
    if (list.isError)
        return (
            <div
                role="alert"
                className="flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-[var(--danger)]"
            >
                <p>{t.errors[errorCode(list.error) ?? "INTERNAL_ERROR"]}</p>
                <Button variant="secondary" onClick={() => void list.refetch()}>
                    {t.common.retry}
                </Button>
            </div>
        );
    if (!isEmpty) return null;
    return (
        <EmptyState
            icon={<EmptyIcon aria-hidden="true" className="h-8 w-8" />}
            title={isTrashed ? t.home.emptyTrashTitle : t.home.emptyProjectsTitle}
            description={isTrashed ? t.home.trashRetentionNotice : t.home.emptyProjectsBody}
            className="rounded-xl border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] py-12"
        />
    );
}

export function ProjectLibrary({ onDelivered }: { onDelivered: () => void }) {
    const [view, setView] = useState<ProjectView>("home");
    const [search, setSearch] = useState("");
    const [selection, setSelection] = useState<Selection | null>(null);
    const { list, mutation, status } = useProjectLibrary(view, search);
    const delivered = list.data?.pages.some((p) => p.data.some((x) => !!x.currentVersionNumber));
    useEffect(() => {
        if (delivered) onDelivered();
    }, [delivered, onDelivered]);
    if (status !== "ready") return null;
    const close = () => setSelection(null);
    return (
        <section className="mt-8 space-y-4">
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
                <ProjectActionDialog selection={selection} mutation={mutation} close={close} />
            ) : null}
        </section>
    );
}

interface LibraryGridProps {
    list: ProjectList;
    selection: Selection | null;
    mutation: ProjectActionProps["mutation"];
    setSelection: (selection: Selection | null) => void;
}

function LibraryGrid({ list, selection, mutation, setSelection }: LibraryGridProps) {
    const { t } = useI18n();
    const projects = list.data?.pages.flatMap((page) => page.data) ?? [];
    if (projects.length === 0) return null;
    const close = () => setSelection(null);
    return (
        <>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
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
                                    close={close}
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
                <div className="flex justify-center pt-2">
                    <Button
                        variant="secondary"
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
