import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import {
    projectMemoriesResponseSchema,
    projectRequirementsResponseSchema,
    type MemoryCategory,
    type ProjectMemoryDto,
} from "@app-builder/contracts";
import { Button } from "../../../components/ui/button.js";
import { Modal } from "../../../components/ui/modal.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { apiRequest } from "../../../lib/api-client.js";
import { queryKeys } from "../../../lib/query-keys.js";

function categoryLabel(category: MemoryCategory, t: ReturnType<typeof useI18n>["t"]): string {
    const map: Record<MemoryCategory, string> = {
        auth_rule: t.workspace.conventionsCategoryAuthRule,
        constraint: t.workspace.conventionsCategoryConstraint,
        requirement: t.workspace.conventionsCategoryRequirement,
        decision: t.workspace.conventionsCategoryDecision,
        architecture: t.workspace.conventionsCategoryArchitecture,
        delivery_summary: t.workspace.conventionsCategoryDeliverySummary,
    };
    return map[category];
}

function MemoryItemRow(props: {
    item: ProjectMemoryDto;
    busy: boolean;
    onDisable: (memoryId: string) => void;
}) {
    const { t } = useI18n();
    const { item, busy, onDisable } = props;
    return (
        <li
            data-testid={`memory-item-${item.id}`}
            className="flex items-start justify-between gap-3 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)]/40 px-3 py-2.5"
        >
            <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-medium text-[var(--text-secondary)]">
                        {categoryLabel(item.category, t)}
                    </span>
                    <span className="text-[var(--text-muted)]">
                        {item.versionNumber !== null
                            ? `V${item.versionNumber}`
                            : t.workspace.conventionsRootVersionTag}
                    </span>
                </div>
                <p className="break-words text-xs leading-relaxed text-[var(--text-primary)]">
                    {item.content}
                </p>
            </div>
            <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                aria-label={`${t.workspace.conventionsDisableButton}: ${item.content.slice(0, 40)}`}
                data-testid={`disable-memory-${item.id}`}
                onClick={() => onDisable(item.id)}
                className="shrink-0 text-xs text-[var(--text-secondary)] hover:text-[var(--danger)]"
            >
                {busy
                    ? t.workspace.conventionsDisablingButton
                    : t.workspace.conventionsDisableButton}
            </Button>
        </li>
    );
}

function MemoryListSection(props: {
    title: string;
    items: readonly ProjectMemoryDto[];
    disablingIds: ReadonlySet<string>;
    onDisable: (memoryId: string) => void;
    testId: string;
}) {
    const { t } = useI18n();
    return (
        <section data-testid={props.testId} className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                {props.title}
            </h3>
            {props.items.length === 0 ? (
                <p className="text-xs text-[var(--text-muted)]">
                    {t.workspace.conventionsSectionEmpty}
                </p>
            ) : (
                <ul className="space-y-2">
                    {props.items.map((item) => (
                        <MemoryItemRow
                            key={item.id}
                            item={item}
                            busy={props.disablingIds.has(item.id)}
                            onDisable={props.onDisable}
                        />
                    ))}
                </ul>
            )}
        </section>
    );
}

function RequirementsSection(props: {
    requirements: readonly { id: string; title: string; description: string; status: string }[];
    criteria: readonly { id: string; logicalKey: string; description: string; status: string }[];
}) {
    const { t } = useI18n();
    const activeReqs = props.requirements.filter((r) => r.status === "active");
    const activeCriteria = props.criteria.filter(
        (c) => c.status === "active" && !c.logicalKey.startsWith("sys:"),
    );
    return (
        <section data-testid="conventions-requirements" className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                {t.workspace.conventionsRequirementsSection}
            </h3>
            {activeReqs.length === 0 && activeCriteria.length === 0 ? (
                <p className="text-xs text-[var(--text-muted)]">
                    {t.workspace.conventionsSectionEmpty}
                </p>
            ) : (
                <div className="space-y-2">
                    {activeReqs.map((req) => (
                        <div
                            key={req.id}
                            className="rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2"
                        >
                            <p className="text-xs font-medium text-[var(--text-primary)]">
                                {req.title}
                            </p>
                            {req.description !== req.title ? (
                                <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                                    {req.description}
                                </p>
                            ) : null}
                        </div>
                    ))}
                    {activeCriteria.length > 0 ? (
                        <ul className="list-disc space-y-1 pl-4 text-xs text-[var(--text-secondary)]">
                            {activeCriteria.map((criterion) => (
                                <li key={criterion.id}>{criterion.description}</li>
                            ))}
                        </ul>
                    ) : null}
                </div>
            )}
        </section>
    );
}

function useProjectConventionsData(projectId: string) {
    const base = `/api/v1/projects/${encodeURIComponent(projectId)}`;
    const reqQuery = useQuery({
        queryKey: [...queryKeys.requirements(projectId), "lineage"] as const,
        queryFn: async ({ signal }) => {
            const { data } = await apiRequest(`${base}/requirements?scope=lineage`, { signal });
            return projectRequirementsResponseSchema.parse(data);
        },
    });
    const memQuery = useQuery({
        queryKey: queryKeys.memories(projectId),
        queryFn: async ({ signal }) => {
            const { data } = await apiRequest(`${base}/memories`, { signal });
            return projectMemoriesResponseSchema.parse(data);
        },
    });
    return { reqQuery, memQuery };
}

interface ConventionsContentProps {
    loading: boolean;
    failed: boolean;
    memories: readonly ProjectMemoryDto[];
    requirements: readonly { id: string; title: string; description: string; status: string }[];
    criteria: readonly { id: string; logicalKey: string; description: string; status: string }[];
    disablingIds: ReadonlySet<string>;
    onDisable: (id: string) => void;
    onRetry: () => void;
}

function hasAnyConventions(props: ConventionsContentProps): boolean {
    if (props.memories.length > 0) return true;
    if (props.requirements.some((r) => r.status === "active")) return true;
    return props.criteria.some((c) => c.status === "active" && !c.logicalKey.startsWith("sys:"));
}

function ConventionsStatusBanner(props: {
    readonly loading: boolean;
    readonly failed: boolean;
    readonly empty: boolean;
    readonly onRetry: () => void;
}) {
    const { t } = useI18n();
    if (props.loading) {
        return (
            <p
                role="status"
                data-testid="conventions-loading"
                className="text-xs text-[var(--text-muted)]"
            >
                {t.common.loading}
            </p>
        );
    }
    if (props.failed) {
        return (
            <div data-testid="conventions-error" className="space-y-2">
                <p role="alert" className="text-xs text-[var(--danger)]">
                    {t.workspace.conventionsLoadError}
                </p>
                <Button variant="secondary" size="sm" onClick={props.onRetry}>
                    {t.workspace.conventionsRetryButton}
                </Button>
            </div>
        );
    }
    if (props.empty) {
        return (
            <p data-testid="conventions-empty" className="text-xs text-[var(--text-muted)]">
                {t.workspace.conventionsEmpty}
            </p>
        );
    }
    return null;
}

function ConventionsContent(props: ConventionsContentProps) {
    const { t } = useI18n();
    const empty = !hasAnyConventions(props);
    if (props.loading || props.failed || empty) {
        return (
            <ConventionsStatusBanner
                loading={props.loading}
                failed={props.failed}
                empty={empty}
                onRetry={props.onRetry}
            />
        );
    }
    const explicit = props.memories.filter((m) => m.sourceType === "user_explicit");
    const inferred = props.memories.filter((m) => m.sourceType !== "user_explicit");
    return (
        <>
            <RequirementsSection requirements={props.requirements} criteria={props.criteria} />
            <MemoryListSection
                title={t.workspace.conventionsExplicitSection}
                items={explicit}
                disablingIds={props.disablingIds}
                onDisable={props.onDisable}
                testId="conventions-explicit-memories"
            />
            <MemoryListSection
                title={t.workspace.conventionsSystemSection}
                items={inferred}
                disablingIds={props.disablingIds}
                onDisable={props.onDisable}
                testId="conventions-system-memories"
            />
        </>
    );
}

function useDisableMemoryMutation(projectId: string) {
    const client = useQueryClient();
    const [disablingIds, setDisablingIds] = useState<ReadonlySet<string>>(() => new Set());
    const [failedIds, setFailedIds] = useState<ReadonlySet<string>>(() => new Set());
    const mutation = useMutation({
        mutationFn: async (memoryId: string) => {
            await apiRequest(
                `/api/v1/projects/${encodeURIComponent(projectId)}/memories/${encodeURIComponent(memoryId)}`,
                { method: "PATCH", body: { status: "superseded" } },
            );
        },
        onMutate: (memoryId) => {
            setDisablingIds((prev) => new Set([...prev, memoryId]));
            setFailedIds((prev) => {
                if (!prev.has(memoryId)) return prev;
                const next = new Set(prev);
                next.delete(memoryId);
                return next;
            });
        },
        onSuccess: async () => {
            await client.invalidateQueries({ queryKey: queryKeys.memories(projectId) });
        },
        onError: (_err, memoryId) => {
            setFailedIds((prev) => new Set([...prev, memoryId]));
        },
        onSettled: (_data, _err, memoryId) => {
            setDisablingIds((prev) => {
                const next = new Set(prev);
                next.delete(memoryId);
                return next;
            });
        },
    });
    return { disablingIds, hasDisableError: failedIds.size > 0, disable: mutation.mutate };
}

function DrawerFooter(props: { fetching: boolean; onRefresh: () => void; onClose: () => void }) {
    const { t } = useI18n();
    return (
        <>
            <Button variant="ghost" size="sm" onClick={props.onRefresh} disabled={props.fetching}>
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t.workspace.conventionsRefreshButton}</span>
            </Button>
            <Button variant="secondary" size="sm" onClick={props.onClose}>
                {t.common.close}
            </Button>
        </>
    );
}

export function ProjectConventionsDrawer({
    projectId,
    onClose,
}: {
    projectId: string;
    onClose: () => void;
}) {
    const { t } = useI18n();
    const { reqQuery, memQuery } = useProjectConventionsData(projectId);
    const { disablingIds, hasDisableError, disable } = useDisableMemoryMutation(projectId);
    const loading = reqQuery.isLoading || memQuery.isLoading;
    const fetching = reqQuery.isFetching || memQuery.isFetching;
    const refreshAll = () => {
        void Promise.all([reqQuery.refetch(), memQuery.refetch()]);
    };
    return (
        <Modal
            open
            onClose={onClose}
            title={t.workspace.conventionsTitle}
            description={t.workspace.conventionsDescription}
            closeLabel={t.common.close}
            widthClassName="max-w-2xl"
            footer={<DrawerFooter fetching={fetching} onRefresh={refreshAll} onClose={onClose} />}
        >
            <div className="max-h-[65vh] space-y-5 overflow-y-auto pr-1">
                {hasDisableError ? (
                    <p
                        role="alert"
                        data-testid="conventions-disable-error"
                        className="text-xs text-[var(--danger)]"
                    >
                        {t.workspace.conventionsDisableError}
                    </p>
                ) : null}
                <ConventionsContent
                    loading={loading}
                    failed={reqQuery.isError || memQuery.isError}
                    memories={memQuery.data?.memories ?? []}
                    requirements={reqQuery.data?.requirements ?? []}
                    criteria={reqQuery.data?.acceptanceCriteria ?? []}
                    disablingIds={disablingIds}
                    onDisable={disable}
                    onRetry={refreshAll}
                />
            </div>
        </Modal>
    );
}
