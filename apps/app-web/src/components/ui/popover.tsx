import type { ReactNode } from "react";
import { Popover as BasePopover } from "@base-ui/react/popover";
import { cn } from "../../lib/cn.js";

export interface PopoverProps {
    trigger: ReactNode;
    triggerLabel?: string;
    triggerClassName?: string;
    children: ReactNode;
    align?: "start" | "center" | "end";
    sideOffset?: number;
    popupClassName?: string;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    testId?: string;
}

export function Popover({
    trigger,
    triggerLabel,
    triggerClassName,
    children,
    align = "end",
    sideOffset = 6,
    popupClassName,
    open,
    onOpenChange,
    testId,
}: PopoverProps) {
    return (
        <BasePopover.Root open={open} onOpenChange={onOpenChange}>
            <BasePopover.Trigger
                aria-label={triggerLabel}
                data-testid={testId}
                className={cn("cursor-pointer outline-none", triggerClassName)}
            >
                {trigger}
            </BasePopover.Trigger>
            <BasePopover.Portal>
                <BasePopover.Positioner
                    align={align}
                    sideOffset={sideOffset}
                    className="z-50 outline-none"
                >
                    <BasePopover.Popup
                        className={cn(
                            "animate-popup-in rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 shadow-lg outline-none",
                            popupClassName,
                        )}
                    >
                        {children}
                    </BasePopover.Popup>
                </BasePopover.Positioner>
            </BasePopover.Portal>
        </BasePopover.Root>
    );
}
