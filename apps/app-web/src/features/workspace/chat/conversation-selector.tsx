import { useState, type FormEvent } from "react";
import { conversationDtoSchema, type ConversationDto } from "@app-builder/contracts";
import { Button } from "../../../components/ui/button.js";
import { Modal } from "../../../components/ui/modal.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { projectChatPath } from "./chat-data.js";
import type { ChatMutation } from "./chat-mutations.js";

interface SelectorProps {
    projectId: string;
    conversations: readonly ConversationDto[];
    selected: ConversationDto | undefined;
    select: (id: string) => void;
    mutation: ChatMutation;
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
                    className="w-full rounded-md border px-2 py-1"
                />
                <Button type="submit" disabled={!title.trim() || busy}>
                    {t.common.save}
                </Button>
            </form>
        </Modal>
    );
}

function ConversationActions({
    selected,
    busy,
    onRename,
    onToggleArchive,
}: {
    selected: ConversationDto;
    busy: boolean;
    onRename: () => void;
    onToggleArchive: () => void;
}) {
    const { t } = useI18n();
    return (
        <div className="flex flex-wrap gap-2">
            <Button variant="ghost" disabled={busy} onClick={onRename}>
                {t.workspace.conversationRename}
            </Button>
            <Button variant="ghost" disabled={busy} onClick={onToggleArchive}>
                {selected.status === "active" ? t.workspace.conversationArchive : t.common.restore}
            </Button>
        </div>
    );
}

function ConversationSelectBar({
    conversations,
    selected,
    select,
    busy,
    onCreate,
}: {
    conversations: readonly ConversationDto[];
    selected: ConversationDto | undefined;
    select: (id: string) => void;
    busy: boolean;
    onCreate: () => void;
}) {
    const { t } = useI18n();
    return (
        <div className="flex flex-wrap gap-2">
            <select
                aria-label={t.workspace.conversationsTitle}
                value={selected?.id ?? ""}
                onChange={(event) => select(event.target.value)}
                disabled={busy || !conversations.length}
                className="min-w-0 flex-1 rounded-md border bg-[var(--bg-surface)] px-2 py-1"
            >
                {!conversations.length ? (
                    <option value="">{t.workspace.conversationsTitle}</option>
                ) : null}
                {conversations.map((item) => (
                    <option key={item.id} value={item.id}>
                        {item.title}
                        {item.status === "archived" ? ` · ${t.home.viewArchived}` : ""}
                    </option>
                ))}
            </select>
            <Button variant="secondary" disabled={busy} onClick={onCreate}>
                {t.workspace.conversationNew}
            </Button>
        </div>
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

export function ConversationSelector({
    projectId,
    conversations,
    selected,
    select,
    mutation,
}: SelectorProps) {
    const [renaming, setRenaming] = useState(false);
    const actions = useConversationActions(projectId, selected, select, mutation);
    return (
        <div className="space-y-2">
            <ConversationSelectBar
                conversations={conversations}
                selected={selected}
                select={select}
                busy={mutation.busy}
                onCreate={() => void actions.create()}
            />
            {selected ? (
                <ConversationActions
                    selected={selected}
                    busy={mutation.busy}
                    onRename={() => setRenaming(true)}
                    onToggleArchive={() =>
                        void actions.patch({
                            status: selected.status === "active" ? "archived" : "active",
                        })
                    }
                />
            ) : null}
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
