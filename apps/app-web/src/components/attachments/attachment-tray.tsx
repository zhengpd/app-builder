import { useCallback, useRef, useState, type DragEvent } from "react";
import { Paperclip, RefreshCw, X } from "lucide-react";
import { useI18n } from "../../i18n/i18n-context.js";
import type { TranslationBundle } from "../../i18n/index.js";
import { apiRequestWithProgress } from "../../lib/api-transfer.js";
import { errorMessage } from "../../lib/error-messages.js";
import { cn } from "../../lib/cn.js";

export type AttachmentUsageKind = "style_reference" | "web_asset" | "issue_screenshot";

export interface AttachedAsset {
    assetId: string;
    filename: string;
    mimeType: string;
    usageKind: AttachmentUsageKind;
}

interface PendingItem {
    localId: string;
    file: File;
    usageKind: AttachmentUsageKind;
    status: "reading" | "uploading" | "error";
    percent: number;
    error: string | null;
}

export interface AttachmentTrayProps {
    projectId?: string;
    attachments: AttachedAsset[];
    onChange: (next: AttachedAsset[]) => void;
    disabled?: boolean;
    maxFiles?: number;
}

const USAGE_OPTIONS: AttachmentUsageKind[] = ["style_reference", "web_asset", "issue_screenshot"];

function defaultUsageFor(file: File): AttachmentUsageKind {
    return file.type.startsWith("image/") ? "style_reference" : "web_asset";
}

function readFileAsBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.addEventListener("load", () => {
            const result = String(reader.result ?? "");
            resolve(result.slice(result.indexOf(",") + 1));
        });
        reader.addEventListener("error", () => reject(reader.error));
        reader.readAsDataURL(file);
    });
}

async function uploadAsset(
    item: PendingItem,
    projectId: string | undefined,
    patch: (localId: string, next: Partial<PendingItem>) => void,
    onDone: (asset: AttachedAsset) => void,
    t: TranslationBundle,
): Promise<void> {
    patch(item.localId, { status: "reading", percent: 0, error: null });
    try {
        const contentBase64 = await readFileAsBase64(item.file);
        patch(item.localId, { status: "uploading", percent: 10 });
        const uploaded = await apiRequestWithProgress<{
            id: string;
            mimeType: string;
            originalFilename: string;
        }>(
            "/api/v1/assets",
            { filename: item.file.name, contentBase64, projectId },
            {
                idempotencyKey: `asset-${item.localId}`,
                onProgress: (progress) =>
                    patch(item.localId, { percent: Math.max(10, progress.percent) }),
            },
        );
        onDone({
            assetId: uploaded.id,
            filename: uploaded.originalFilename,
            mimeType: uploaded.mimeType,
            usageKind: item.usageKind,
        });
    } catch (error) {
        patch(item.localId, { status: "error", error: errorMessage(error, t) });
    }
}

function createPendingItems(
    files: readonly File[],
    room: number,
    counter: { current: number },
): PendingItem[] {
    return files.slice(0, Math.max(0, room)).map((file) => {
        counter.current += 1;
        return {
            localId: `local-${counter.current}`,
            file,
            usageKind: defaultUsageFor(file),
            status: "reading",
            percent: 0,
            error: null,
        };
    });
}

function useAttachmentUploader(
    projectId: string | undefined,
    attachments: AttachedAsset[],
    onChange: (next: AttachedAsset[]) => void,
    maxFiles: number,
) {
    const { t } = useI18n();
    const [pending, setPending] = useState<PendingItem[]>([]);
    const counterRef = useRef(0);
    const attachmentsRef = useRef(attachments);
    attachmentsRef.current = attachments;

    const patch = useCallback((localId: string, next: Partial<PendingItem>) => {
        setPending((prev) => prev.map((p) => (p.localId === localId ? { ...p, ...next } : p)));
    }, []);

    const start = useCallback(
        (item: PendingItem) => {
            void uploadAsset(
                item,
                projectId,
                patch,
                (asset) => {
                    setPending((prev) => prev.filter((p) => p.localId !== item.localId));
                    onChange([...attachmentsRef.current, asset]);
                },
                t,
            );
        },
        [onChange, patch, projectId, t],
    );

    const addFiles = useCallback(
        (files: readonly File[]) => {
            const room = maxFiles - attachmentsRef.current.length - pending.length;
            const items = createPendingItems(files, room, counterRef);
            setPending((prev) => [...prev, ...items]);
            items.forEach(start);
        },
        [maxFiles, pending.length, start],
    );

    const remove = useCallback((localId: string) => {
        setPending((prev) => prev.filter((p) => p.localId !== localId));
    }, []);

    return { pending, addFiles, start, remove, patch };
}

function UsageSelect({
    value,
    onChange,
    disabled,
    label,
}: {
    value: AttachmentUsageKind;
    onChange: (next: AttachmentUsageKind) => void;
    disabled?: boolean;
    label: string;
}) {
    const { t } = useI18n();
    const labels: Record<AttachmentUsageKind, string> = {
        style_reference: t.common.attachmentUsageStyle,
        web_asset: t.common.attachmentUsageWeb,
        issue_screenshot: t.common.attachmentUsageIssue,
    };
    return (
        <select
            aria-label={label}
            value={value}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value as AttachmentUsageKind)}
            className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1 py-0.5 text-[10px] text-[var(--text-secondary)]"
        >
            {USAGE_OPTIONS.map((option) => (
                <option key={option} value={option}>
                    {labels[option]}
                </option>
            ))}
        </select>
    );
}

function PendingStatus({ item, onRetry }: { item: PendingItem; onRetry: () => void }) {
    const { t } = useI18n();
    if (item.status === "error") {
        return (
            <>
                <span className="text-[10px] text-[var(--danger)]">{item.error}</span>
                <button
                    type="button"
                    aria-label={t.common.attachmentRetry}
                    onClick={onRetry}
                    className="rounded p-0.5 text-[var(--accent)] hover:bg-[var(--accent-subtle)] cursor-pointer"
                >
                    <RefreshCw className="h-3 w-3" />
                </button>
            </>
        );
    }
    return (
        <span className="flex items-center gap-1 text-[10px] text-[var(--text-muted)]">
            <span className="h-1 w-16 overflow-hidden rounded bg-[var(--bg-subtle)]">
                <span
                    className="block h-full bg-[var(--accent)]"
                    style={{ width: `${item.percent}%` }}
                />
            </span>
            {item.percent}%
        </span>
    );
}

function PendingRow({
    item,
    onRetry,
    onRemove,
    onUsageChange,
}: {
    item: PendingItem;
    onRetry: () => void;
    onRemove: () => void;
    onUsageChange: (kind: AttachmentUsageKind) => void;
}) {
    const { t } = useI18n();
    return (
        <div
            data-testid="attachment-pending"
            className="flex items-center gap-2 rounded-lg border border-[var(--border-default)] px-2 py-1.5 text-xs"
        >
            <span className="max-w-40 truncate text-[var(--text-primary)]">{item.file.name}</span>
            <PendingStatus item={item} onRetry={onRetry} />
            <UsageSelect
                value={item.usageKind}
                onChange={onUsageChange}
                label={t.common.attachmentUsageLabel}
            />
            <button
                type="button"
                aria-label={t.common.attachmentRemove}
                onClick={onRemove}
                className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] cursor-pointer"
            >
                <X className="h-3 w-3" />
            </button>
        </div>
    );
}

function AttachedRow({
    asset,
    disabled,
    onUsageChange,
    onRemove,
}: {
    asset: AttachedAsset;
    disabled: boolean;
    onUsageChange: (kind: AttachmentUsageKind) => void;
    onRemove: () => void;
}) {
    const { t } = useI18n();
    return (
        <div
            data-testid="attachment-item"
            className="flex items-center gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-2 py-1.5 text-xs"
        >
            <span className="max-w-40 truncate text-[var(--text-primary)]">{asset.filename}</span>
            <UsageSelect
                value={asset.usageKind}
                disabled={disabled}
                label={t.common.attachmentUsageLabel}
                onChange={onUsageChange}
            />
            <button
                type="button"
                aria-label={t.common.attachmentRemove}
                disabled={disabled}
                onClick={onRemove}
                className="ml-auto rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] cursor-pointer"
            >
                <X className="h-3 w-3" />
            </button>
        </div>
    );
}

function AttachedList({
    attachments,
    disabled,
    onChange,
}: {
    attachments: AttachedAsset[];
    disabled: boolean;
    onChange: (next: AttachedAsset[]) => void;
}) {
    return (
        <>
            {attachments.map((asset) => (
                <AttachedRow
                    key={asset.assetId}
                    asset={asset}
                    disabled={disabled}
                    onUsageChange={(usageKind) =>
                        onChange(
                            attachments.map((a) =>
                                a.assetId === asset.assetId ? { ...a, usageKind } : a,
                            ),
                        )
                    }
                    onRemove={() =>
                        onChange(attachments.filter((a) => a.assetId !== asset.assetId))
                    }
                />
            ))}
        </>
    );
}

function PendingList({
    pending,
    start,
    remove,
    patch,
}: {
    pending: PendingItem[];
    start: (item: PendingItem) => void;
    remove: (localId: string) => void;
    patch: (localId: string, next: Partial<PendingItem>) => void;
}) {
    return (
        <>
            {pending.map((item) => (
                <PendingRow
                    key={item.localId}
                    item={item}
                    onRetry={() => start(item)}
                    onRemove={() => remove(item.localId)}
                    onUsageChange={(usageKind) => patch(item.localId, { usageKind })}
                />
            ))}
        </>
    );
}

function TrayAddButton({
    disabled,
    onFiles,
}: {
    disabled: boolean;
    onFiles: (files: readonly File[]) => void;
}) {
    const { t } = useI18n();
    const inputRef = useRef<HTMLInputElement>(null);
    return (
        <>
            <button
                type="button"
                disabled={disabled}
                data-testid="attachment-add"
                onClick={() => inputRef.current?.click()}
                className={cn(
                    "inline-flex items-center gap-1 self-start rounded-lg px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] cursor-pointer",
                    disabled && "opacity-50 cursor-not-allowed",
                )}
            >
                <Paperclip className="h-3 w-3" />
                {t.common.attachFiles}
            </button>
            <input
                ref={inputRef}
                type="file"
                multiple
                hidden
                onChange={(event) => {
                    onFiles(Array.from(event.target.files ?? []));
                    event.target.value = "";
                }}
            />
        </>
    );
}

export function AttachmentTray({
    projectId,
    attachments,
    onChange,
    disabled = false,
    maxFiles = 12,
}: AttachmentTrayProps) {
    const uploader = useAttachmentUploader(projectId, attachments, onChange, maxFiles);

    const addFiles = (files: readonly File[]) => {
        if (!disabled) {
            uploader.addFiles(files);
        }
    };
    const onDrop = (event: DragEvent) => {
        event.preventDefault();
        addFiles(Array.from(event.dataTransfer.files));
    };
    const full = attachments.length + uploader.pending.length >= maxFiles;

    return (
        <div
            data-testid="attachment-tray"
            onDragOver={(event) => event.preventDefault()}
            onDrop={onDrop}
            onPaste={(event) => {
                const files = Array.from(event.clipboardData.files);
                if (files.length > 0) {
                    event.preventDefault();
                    addFiles(files);
                }
            }}
            className="flex flex-col gap-1.5"
        >
            <AttachedList attachments={attachments} disabled={disabled} onChange={onChange} />
            <PendingList
                pending={uploader.pending}
                start={uploader.start}
                remove={uploader.remove}
                patch={uploader.patch}
            />
            <TrayAddButton disabled={disabled || full} onFiles={addFiles} />
        </div>
    );
}
