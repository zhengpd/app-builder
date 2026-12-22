import type { ReactNode } from "react";
import { Menu } from "@base-ui/react/menu";
import { cn } from "../../lib/cn.js";

export interface DropdownProps {
    trigger: ReactNode;
    triggerLabel: string;
    children: ReactNode;
    align?: "left" | "right";
    testId?: string;
    triggerClassName?: string;
    popupClassName?: string;
}

/** Menu dropdown built on Base UI Menu with Portal positioning and keyboard navigation. */
export function Dropdown({
    trigger,
    triggerLabel,
    children,
    align = "right",
    testId,
    triggerClassName,
    popupClassName,
}: DropdownProps) {
    return (
        <Menu.Root>
            <Menu.Trigger
                aria-label={triggerLabel}
                data-testid={testId}
                className={cn(
                    "inline-flex h-8 items-center justify-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] shadow-xs transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] cursor-pointer",
                    triggerClassName,
                )}
            >
                {trigger}
            </Menu.Trigger>
            <Menu.Portal>
                <Menu.Positioner
                    align={align === "right" ? "end" : "start"}
                    sideOffset={4}
                    className="z-50 outline-none"
                >
                    <Menu.Popup
                        className={cn(
                            "animate-popup-in min-w-40 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 shadow-lg outline-none",
                            popupClassName,
                        )}
                    >
                        {children}
                    </Menu.Popup>
                </Menu.Positioner>
            </Menu.Portal>
        </Menu.Root>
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
        <Menu.Item
            disabled={disabled}
            data-testid={testId}
            onClick={onSelect}
            className={cn(
                "flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-medium outline-none select-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45",
                danger
                    ? "text-[var(--danger)] data-[highlighted]:bg-red-50"
                    : "text-[var(--text-primary)] data-[highlighted]:bg-[var(--bg-subtle)]",
            )}
        >
            {children}
        </Menu.Item>
    );
}
