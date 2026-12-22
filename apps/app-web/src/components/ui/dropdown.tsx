import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../../lib/cn.js";

export interface DropdownProps {
    trigger: ReactNode;
    triggerLabel: string;
    children: ReactNode;
    align?: "left" | "right";
    testId?: string;
}

function useDropdownDismiss(
    open: boolean,
    rootRef: React.RefObject<HTMLDivElement | null>,
    triggerRef: React.RefObject<HTMLButtonElement | null>,
    setOpen: (next: boolean) => void,
) {
    useEffect(() => {
        if (!open) {
            return;
        }
        const onPointerDown = (event: MouseEvent) => {
            if (!rootRef.current?.contains(event.target as Node)) {
                setOpen(false);
            }
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                setOpen(false);
                triggerRef.current?.focus();
            }
        };
        document.addEventListener("mousedown", onPointerDown);
        document.addEventListener("keydown", onKeyDown);
        return () => {
            document.removeEventListener("mousedown", onPointerDown);
            document.removeEventListener("keydown", onKeyDown);
        };
    }, [open, rootRef, triggerRef, setOpen]);
}

/** Menu dropdown: closes on Escape / outside click, restores trigger focus. */
export function Dropdown({
    trigger,
    triggerLabel,
    children,
    align = "right",
    testId,
}: DropdownProps) {
    const [open, setOpen] = useState(false);
    const rootRef = useRef<HTMLDivElement>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);

    useDropdownDismiss(open, rootRef, triggerRef, setOpen);

    return (
        <div ref={rootRef} className="relative inline-block">
            <button
                ref={triggerRef}
                type="button"
                aria-haspopup="menu"
                aria-expanded={open}
                aria-label={triggerLabel}
                data-testid={testId}
                onClick={() => setOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] cursor-pointer"
            >
                {trigger}
            </button>
            {open ? (
                <div
                    role="menu"
                    className={cn(
                        "absolute z-40 mt-1 min-w-44 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] py-1 shadow-lg",
                        align === "right" ? "right-0" : "left-0",
                    )}
                    onClick={() => setOpen(false)}
                >
                    {children}
                </div>
            ) : null}
        </div>
    );
}

export interface DropdownItemProps {
    onSelect: () => void;
    children: ReactNode;
    danger?: boolean;
    disabled?: boolean;
    testId?: string;
}

export function DropdownItem({
    onSelect,
    children,
    danger = false,
    disabled = false,
    testId,
}: DropdownItemProps) {
    return (
        <button
            type="button"
            role="menuitem"
            disabled={disabled}
            data-testid={testId}
            onClick={onSelect}
            className={cn(
                "flex w-full items-center gap-2 px-3 py-2 text-left text-xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
                danger
                    ? "text-[var(--danger)] hover:bg-red-50"
                    : "text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]",
            )}
        >
            {children}
        </button>
    );
}
