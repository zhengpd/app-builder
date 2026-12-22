import type { ReactNode } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import { cn } from "../../lib/cn.js";
import { Button } from "./button.js";

export interface ModalProps {
    open: boolean;
    onClose: () => void;
    title: string;
    description?: string;
    children?: ReactNode;
    footer?: ReactNode;
    /** Danger styling for destructive confirmations. */
    danger?: boolean;
    closeLabel: string;
    widthClassName?: string;
}

function ModalHeader({
    title,
    description,
    danger,
    closeLabel,
    onClose,
}: Pick<ModalProps, "title" | "description" | "danger" | "closeLabel" | "onClose">) {
    return (
        <div className="flex items-start justify-between gap-4 border-b border-[var(--border-default)] px-5 py-3.5">
            <div>
                <Dialog.Title
                    className={cn(
                        "text-sm font-semibold",
                        danger ? "text-[var(--danger)]" : "text-[var(--text-primary)]",
                    )}
                >
                    {title}
                </Dialog.Title>
                {description ? (
                    <Dialog.Description className="mt-1 text-xs leading-relaxed text-[var(--text-secondary)]">
                        {description}
                    </Dialog.Description>
                ) : null}
            </div>
            <Dialog.Close
                aria-label={closeLabel}
                onClick={onClose}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] cursor-pointer"
            >
                <X className="h-4 w-4" />
            </Dialog.Close>
        </div>
    );
}

export function Modal({
    open,
    onClose,
    title,
    description,
    children,
    footer,
    danger = false,
    closeLabel,
    widthClassName = "max-w-md",
}: ModalProps) {
    return (
        <Dialog.Root
            open={open}
            onOpenChange={(nextOpen) => {
                if (!nextOpen) onClose();
            }}
        >
            <Dialog.Portal>
                <Dialog.Backdrop className="fixed inset-0 z-50 bg-slate-900/35 backdrop-blur-[1px]" />
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <Dialog.Popup
                        className={cn(
                            "w-full rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-xl outline-none",
                            widthClassName,
                        )}
                    >
                        <ModalHeader
                            title={title}
                            description={description}
                            danger={danger}
                            closeLabel={closeLabel}
                            onClose={onClose}
                        />
                        <div className="px-5 py-4 text-[13px] text-[var(--text-primary)]">
                            {children}
                        </div>
                        {footer ? (
                            <div className="flex justify-end gap-2 border-t border-[var(--border-default)] px-5 py-3">
                                {footer}
                            </div>
                        ) : null}
                    </Dialog.Popup>
                </div>
            </Dialog.Portal>
        </Dialog.Root>
    );
}

export interface ConfirmModalProps {
    open: boolean;
    onClose: () => void;
    onConfirm: () => void;
    title: string;
    description?: string;
    confirmLabel: string;
    cancelLabel: string;
    closeLabel: string;
    danger?: boolean;
    busy?: boolean;
    children?: ReactNode;
}

export function ConfirmModal(props: ConfirmModalProps) {
    return (
        <Modal
            open={props.open}
            onClose={props.onClose}
            title={props.title}
            description={props.description}
            danger={props.danger}
            closeLabel={props.closeLabel}
            footer={
                <>
                    <Button variant="secondary" size="sm" onClick={props.onClose}>
                        {props.cancelLabel}
                    </Button>
                    <Button
                        variant={props.danger ? "danger" : "primary"}
                        size="sm"
                        onClick={props.onConfirm}
                        disabled={props.busy}
                        data-testid="confirm-modal-confirm"
                    >
                        {props.confirmLabel}
                    </Button>
                </>
            }
        >
            {props.children}
        </Modal>
    );
}
