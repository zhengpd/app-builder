import type { ReactNode } from "react";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "../../lib/cn.js";

export interface SelectOption<T extends string = string> {
    value: T;
    label: string;
    description?: string;
    disabled?: boolean;
}

export interface SelectProps<T extends string = string> {
    value: T;
    onValueChange: (value: T) => void;
    options: ReadonlyArray<SelectOption<T>>;
    ariaLabel: string;
    placeholder?: string;
    disabled?: boolean;
    size?: "xs" | "sm";
    className?: string;
    popupClassName?: string;
    align?: "start" | "center" | "end";
    testId?: string;
    leadingIcon?: ReactNode;
}

const triggerSizeClasses = {
    xs: "h-7 px-2 text-xs gap-1 rounded-md",
    sm: "h-8 px-2.5 text-[13px] gap-1.5 rounded-lg",
};

function SelectOptionItem<T extends string>({ option }: { option: SelectOption<T> }) {
    return (
        <BaseSelect.Item
            value={option.value}
            disabled={option.disabled}
            className="flex cursor-pointer items-start gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-[var(--text-primary)] outline-none select-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45 data-[highlighted]:bg-[var(--bg-subtle)]"
        >
            <span className="mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[var(--accent)]">
                <BaseSelect.ItemIndicator>
                    <Check className="h-3.5 w-3.5" />
                </BaseSelect.ItemIndicator>
            </span>
            <span className="min-w-0 flex-1">
                <BaseSelect.ItemText className="block truncate font-medium">
                    {option.label}
                </BaseSelect.ItemText>
                {option.description ? (
                    <span className="mt-0.5 block text-[11px] leading-snug text-[var(--text-muted)]">
                        {option.description}
                    </span>
                ) : null}
            </span>
        </BaseSelect.Item>
    );
}

function SelectPopup<T extends string>({
    options,
    align,
    popupClassName,
}: {
    options: ReadonlyArray<SelectOption<T>>;
    align: "start" | "center" | "end";
    popupClassName?: string;
}) {
    return (
        <BaseSelect.Portal>
            <BaseSelect.Positioner
                align={align}
                sideOffset={4}
                alignItemWithTrigger={false}
                className="z-50 outline-none"
            >
                <BaseSelect.Popup
                    className={cn(
                        "animate-popup-in max-h-72 min-w-40 overflow-y-auto rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] p-1 shadow-lg outline-none",
                        popupClassName,
                    )}
                >
                    {options.map((option) => (
                        <SelectOptionItem key={option.value} option={option} />
                    ))}
                </BaseSelect.Popup>
            </BaseSelect.Positioner>
        </BaseSelect.Portal>
    );
}

export function Select<T extends string = string>({
    value,
    onValueChange,
    options,
    ariaLabel,
    placeholder,
    disabled = false,
    size = "sm",
    className,
    popupClassName,
    align = "start",
    testId,
    leadingIcon,
}: SelectProps<T>) {
    const selected = options.find((opt) => opt.value === value);
    return (
        <BaseSelect.Root
            value={value}
            onValueChange={(next) => {
                if (next !== null) onValueChange(next as T);
            }}
            disabled={disabled}
        >
            <BaseSelect.Trigger
                aria-label={ariaLabel}
                data-testid={testId}
                className={cn(
                    "inline-flex min-w-0 items-center justify-between border border-[var(--border-default)] bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-xs transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer",
                    triggerSizeClasses[size],
                    className,
                )}
            >
                <span className="flex min-w-0 items-center gap-1.5 truncate">
                    {leadingIcon}
                    <span className="truncate">{selected?.label ?? placeholder ?? ""}</span>
                </span>
                <BaseSelect.Icon className="shrink-0 text-[var(--text-muted)]">
                    <ChevronDown className="h-3.5 w-3.5" />
                </BaseSelect.Icon>
            </BaseSelect.Trigger>
            <SelectPopup options={options} align={align} popupClassName={popupClassName} />
        </BaseSelect.Root>
    );
}
