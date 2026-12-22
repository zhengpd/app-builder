import { useState, type FormEvent } from "react";
import {
    Archive,
    History,
    MessageSquare,
    MoreHorizontal,
    Pencil,
    Plus,
    RotateCcw,
} from "lucide-react";
import { conversationDtoSchema, type ConversationDto } from "@app-builder/contracts";
import { Button } from "../../../components/ui/button.js";
import { Dropdown, DropdownItem } from "../../../components/ui/dropdown.js";
import { Modal } from "../../../components/ui/modal.js";
import { Select } from "../../../components/ui/select.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { projectChatPath } from "./chat-data.js";
import type { ChatMutation } from "./chat-mutations.js";

interface SelectorProps {
    projectId: string;
    conversations: readonly ConversationDto[];
    selected: ConversationDto | undefined;
    select: (id: string) => void;
    mutation: ChatMutation;
    onOpenPlans: () => void;
}

function RenameConversation({
    selected,
    rename,
    close,
    busy,
}: {
    selected: ConversationDto;
    rename: (title: string) => Promise<boolean>;
    close: () => void;
    busy: boolean;
}) {
    const { t } = useI18n();
    const [title, setTitle] = useState(selected.title);
    const submit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (title.trim() && !busy && (await rename(title.trim()))) close();
    };
    return (
        <Modal
            open
            title={t.workspace.conversationRename}
            closeLabel={t.common.close}
            onClose={close}
        >
            <form onSubmit={(event) => void submit(event)} className="space-y-3">
                <input
                    aria-label={t.workspace.conversationRename}
                    value={title}
                    maxLength={120}
                    onChange={(event) => setTitle(event.target.value)}
                    className="h-8 w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs"
                />
                <div className="flex justify-end gap-2 pt-1">
                    <Button variant="secondary" size="sm" disabled={busy} onClick={close}>
                        {t.common.cancel}
                    </Button>
                    <Button type="submit" size="sm" disabled={!title.trim() || busy}>
                        {t.common.save}
                    </Button>
                </div>
            </form>
        </Modal>
    );
}

function useConversationActions(
    projectId: string,
    selected: ConversationDto | undefined,
    select: (id: string) => void,
    mutation: ChatMutation,
) {
    const { t } = useI18n();
    const listPath = `${projectChatPath(projectId)}/conversations`;
    const create = async () => {
        const created = await mutation.submit<unknown>({
            path: listPath,
            body: { title: t.workspace.conversationDefaultName },
        });
        const parsed = conversationDtoSchema.safeParse(created);
        if (parsed.success) select(parsed.data.id);
    };
    const patch = async (body: { title: string } | { status: "archived" | "active" }) =>
        selected
            ? Boolean(
                  await mutation.submit({
                      path: `${listPath}/${encodeURIComponent(selected.id)}`,
                      method: "PATCH",
                      body,
                  }),
              )
            : false;
    return { create, patch };
}

function ConversationMoreMenu({
    selected,
    busy,
    onOpenPlans,
    onRename,
    onToggleArchive,
}: {
    selected: ConversationDto | undefined;
    busy: boolean;
    onOpenPlans: () => void;
    onRename: () => void;
    onToggleArchive: () => void;
}) {
    const { t } = useI18n();
    return (
        <Dropdown
            trigger={<MoreHorizontal className="h-3.5 w-3.5" />}
            triggerLabel={t.common.more}
            triggerClassName="h-7 w-7 px-0"
        >
            <DropdownItem onSelect={onOpenPlans}>
                <History className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>{t.workspace.plansHistoryTitle}</span>
            </DropdownItem>
            {selected ? (
                <>
                    <DropdownItem disabled={busy} onSelect={onRename}>
                        <Pencil className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        <span>{t.workspace.conversationRename}</span>
                    </DropdownItem>
                    <DropdownItem disabled={busy} onSelect={onToggleArchive}>
                        {selected.status === "active" ? (
                            <Archive className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        ) : (
                            <RotateCcw className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        )}
                        <span>
                            {selected.status === "active"
                                ? t.workspace.conversationArchive
                                : t.common.restore}
                        </span>
                    </DropdownItem>
                </>
            ) : null}
        </Dropdown>
    );
}

function ConversationOptionsSelect({
    conversations,
    selected,
    select,
    disabled,
}: {
    conversations: readonly ConversationDto[];
    selected: ConversationDto | undefined;
    select: (id: string) => void;
    disabled: boolean;
}) {
    const { t } = useI18n();
    const options = conversations.length
        ? conversations.map((item) => ({
              value: item.id,
              label: `${item.title}${item.status === "archived" ? ` · ${t.home.viewArchived}` : ""}`,
          }))
        : [{ value: "", label: t.workspace.conversationsTitle }];
    return (
        <Select
            ariaLabel={t.workspace.conversationsTitle}
            value={selected?.id ?? ""}
            onValueChange={(next) => next && select(next)}
            options={options}
            disabled={disabled || !conversations.length}
            size="xs"
            leadingIcon={
                <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            }
            className="max-w-[260px] border-transparent bg-transparent px-2 text-[13px] font-medium shadow-none hover:border-[var(--border-default)] hover:bg-[var(--bg-subtle)]/70"
            popupClassName="min-w-52 max-w-72"
        />
    );
}

export function ConversationSelector(props: SelectorProps) {
    const { projectId, conversations, selected, select, mutation, onOpenPlans } = props;
    const { t } = useI18n();
    const [renaming, setRenaming] = useState(false);
    const actions = useConversationActions(projectId, selected, select, mutation);
    const toggleArchive = () =>
        selected &&
        void actions.patch({ status: selected.status === "active" ? "archived" : "active" });

    return (
        <div className="flex items-center justify-between gap-2">
            <ConversationOptionsSelect
                conversations={conversations}
                selected={selected}
                select={select}
                disabled={mutation.busy}
            />
            <div className="flex shrink-0 items-center gap-1.5">
                <Button
                    variant="secondary"
                    size="icon-xs"
                    disabled={mutation.busy}
                    aria-label={t.workspace.conversationNew}
                    title={t.workspace.conversationNew}
                    onClick={() => void actions.create()}
                >
                    <Plus className="h-3.5 w-3.5" />
                </Button>
                <ConversationMoreMenu
                    selected={selected}
                    busy={mutation.busy}
                    onOpenPlans={onOpenPlans}
                    onRename={() => setRenaming(true)}
                    onToggleArchive={toggleArchive}
                />
            </div>
            {selected && renaming ? (
                <RenameConversation
                    key={selected.id}
                    selected={selected}
                    busy={mutation.busy}
                    rename={(title) => actions.patch({ title })}
                    close={() => setRenaming(false)}
                />
            ) : null}
        </div>
    );
}
