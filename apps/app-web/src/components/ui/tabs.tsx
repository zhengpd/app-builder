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

/** Accessible tab strip with Left/Right keyboard navigation. */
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
            className={cn(
                "flex items-center gap-1 border-b border-[var(--border-default)] px-4 pt-2",
                className,
            )}
        >
            {items.map((item, index) => (
                <button
                    key={item.id}
                    ref={(el) => {
                        if (el) {
                            refs.current.set(item.id, el);
                        }
                    }}
                    type="button"
                    role="tab"
                    aria-selected={active === item.id}
                    tabIndex={active === item.id ? 0 : -1}
                    data-testid={item.testId ?? `tab-${item.id}`}
                    onClick={() => onSelect(item.id)}
                    onKeyDown={(event) => onKeyDown(event, index)}
                    className={cn(
                        "border-b-2 px-3 py-2 text-xs font-medium cursor-pointer",
                        active === item.id
                            ? "border-[var(--accent)] text-[var(--accent)]"
                            : "border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
                    )}
                >
                    {item.label}
                </button>
            ))}
        </div>
    );
}
