import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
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

const FOCUSABLE =
    'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])';

function trapTabKey(event: KeyboardEvent, panel: HTMLElement) {
    if (event.key !== "Tab") {
        return;
    }
    const nodes = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null,
    );
    if (nodes.length === 0) {
        return;
    }
    const first = nodes[0]!;
    const last = nodes[nodes.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
    }
}

function useModalFocus(
    open: boolean,
    onClose: () => void,
    panelRef: React.RefObject<HTMLDivElement | null>,
) {
    const restoreRef = useRef<HTMLElement | null>(null);
    useEffect(() => {
        if (!open) {
            return;
        }
        restoreRef.current = document.activeElement as HTMLElement | null;
        const panel = panelRef.current;
        const target = panel?.querySelector<HTMLElement>(FOCUSABLE) ?? panel;
        target?.focus();
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.stopPropagation();
                onClose();
                return;
            }
            if (panel) {
                trapTabKey(event, panel);
            }
        };
        document.addEventListener("keydown", onKeyDown, true);
        return () => {
            document.removeEventListener("keydown", onKeyDown, true);
            restoreRef.current?.focus();
        };
    }, [open, onClose, panelRef]);
}

interface ModalContentProps {
    titleId: string;
    title: string;
    description?: string;
    danger: boolean;
    closeLabel: string;
    onClose: () => void;
    children?: ReactNode;
    footer?: ReactNode;
}

function ModalHeader({
    titleId,
    title,
    description,
    danger,
    closeLabel,
    onClose,
}: ModalContentProps) {
    return (
        <div className="flex items-start justify-between gap-4 border-b border-[var(--border-default)] px-5 py-4">
            <div>
                <h2
                    id={titleId}
                    className={cn(
                        "text-sm font-semibold",
                        danger ? "text-[var(--danger)]" : "text-[var(--text-primary)]",
                    )}
                >
                    {title}
                </h2>
                {description ? (
                    <p className="mt-1 text-xs text-[var(--text-secondary)]">{description}</p>
                ) : null}
            </div>
            <button
                type="button"
                aria-label={closeLabel}
                onClick={onClose}
                className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] cursor-pointer"
            >
                <X className="h-4 w-4" />
            </button>
        </div>
    );
}

function ModalPanel({
    panelRef,
    widthClassName,
    children,
    footer,
    ...content
}: ModalContentProps & {
    panelRef: React.RefObject<HTMLDivElement | null>;
    widthClassName: string;
}) {
    return (
        <div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={content.titleId}
            tabIndex={-1}
            className={cn(
                "w-full rounded-xl bg-[var(--bg-surface)] shadow-xl outline-none",
                widthClassName,
            )}
        >
            <ModalHeader {...content} />
            <div className="px-5 py-4 text-sm text-[var(--text-primary)]">{children}</div>
            {footer ? (
                <div className="flex justify-end gap-2 border-t border-[var(--border-default)] px-5 py-3">
                    {footer}
                </div>
            ) : null}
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
    const titleId = useId();
    const panelRef = useRef<HTMLDivElement>(null);

    useModalFocus(open, onClose, panelRef);

    if (!open) {
        return null;
    }

    return createPortal(
        <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
            onMouseDown={(event) => {
                if (event.target === event.currentTarget) {
                    onClose();
                }
            }}
        >
            <ModalPanel
                panelRef={panelRef}
                titleId={titleId}
                title={title}
                description={description}
                danger={danger}
                closeLabel={closeLabel}
                onClose={onClose}
                widthClassName={widthClassName}
                footer={footer}
            >
                {children}
            </ModalPanel>
        </div>,
        document.body,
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
                    <Button variant="secondary" onClick={props.onClose}>
                        {props.cancelLabel}
                    </Button>
                    <Button
                        variant={props.danger ? "danger" : "primary"}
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
