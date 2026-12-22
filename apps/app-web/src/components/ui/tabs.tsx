import { useRef, type ReactNode } from "react";
import { cn } from "../../lib/cn.js";

export interface TabItem<T extends string> {
    id: T;
    label: ReactNode;
    testId?: string;
}

export interface TabsProps<T extends string> {
    items: ReadonlyArray<TabItem<T>>;
    active: T;
    onSelect: (id: T) => void;
    ariaLabel: string;
    className?: string;
}

function useTabNavigation<T extends string>(
    items: ReadonlyArray<TabItem<T>>,
    onSelect: (id: T) => void,
) {
    const refs = useRef(new Map<T, HTMLButtonElement>());
    const onKeyDown = (event: React.KeyboardEvent, index: number) => {
        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") {
            return;
        }
        event.preventDefault();
        const delta = event.key === "ArrowRight" ? 1 : -1;
        const next = items[(index + delta + items.length) % items.length]!;
        onSelect(next.id);
        refs.current.get(next.id)?.focus();
    };
    return { refs, onKeyDown };
}

/** Accessible underline tab strip with Left/Right keyboard navigation. */
export function Tabs<T extends string>({
    items,
    active,
    onSelect,
    ariaLabel,
    className,
}: TabsProps<T>) {
    const { refs, onKeyDown } = useTabNavigation(items, onSelect);

    return (
        <div
            role="tablist"
            aria-label={ariaLabel}
            className={cn("flex items-center gap-1 px-4", className)}
        >
            {items.map((item, index) => (
                <button
                    key={item.id}
                    ref={(el) => {
                        if (el) refs.current.set(item.id, el);
                    }}
                    type="button"
                    role="tab"
                    aria-selected={active === item.id}
                    tabIndex={active === item.id ? 0 : -1}
                    data-testid={item.testId ?? `tab-${item.id}`}
                    onClick={() => onSelect(item.id)}
                    onKeyDown={(event) => onKeyDown(event, index)}
                    className={cn(
                        "relative h-10 border-b-2 px-3 text-[13px] font-medium transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]/40",
                        active === item.id
                            ? "border-[var(--accent)] text-[var(--text-primary)]"
                            : "border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
                    )}
                >
                    {item.label}
                </button>
            ))}
        </div>
    );
}

export interface SegmentedOption<T extends string> {
    value: T;
    label: ReactNode;
    title?: string;
    testId?: string;
}

export interface SegmentedControlProps<T extends string> {
    options: ReadonlyArray<SegmentedOption<T>>;
    value: T;
    onChange: (value: T) => void;
    ariaLabel: string;
    disabled?: boolean;
    className?: string;
}

/** Subtle neutral track with white active pill (never brand-blue primary fill). */
export function SegmentedControl<T extends string>({
    options,
    value,
    onChange,
    ariaLabel,
    disabled = false,
    className,
}: SegmentedControlProps<T>) {
    return (
        <div
            role="group"
            aria-label={ariaLabel}
            className={cn(
                "inline-flex items-center rounded-lg bg-[var(--bg-subtle)] p-0.5",
                className,
            )}
        >
            {options.map((opt) => {
                const active = opt.value === value;
                return (
                    <button
                        key={opt.value}
                        type="button"
                        aria-pressed={active}
                        disabled={disabled}
                        title={opt.title}
                        data-testid={opt.testId}
                        onClick={() => onChange(opt.value)}
                        className={cn(
                            "inline-flex h-7 items-center justify-center gap-1 rounded-md px-2.5 text-xs font-medium transition-all cursor-pointer disabled:cursor-not-allowed disabled:opacity-50",
                            active
                                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
                        )}
                    >
                        {opt.label}
                    </button>
                );
            })}
        </div>
    );
}
