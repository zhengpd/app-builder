import type { ReactNode } from "react";
import { cn } from "../../lib/cn.js";

export interface EmptyStateProps {
    icon?: ReactNode;
    title: string;
    description?: string;
    action?: ReactNode;
    className?: string;
    testId?: string;
}

export function EmptyState({
    icon,
    title,
    description,
    action,
    className,
    testId,
}: EmptyStateProps) {
    return (
        <div
            data-testid={testId}
            className={cn(
                "flex h-full flex-col items-center justify-center gap-2.5 p-8 text-center",
                className,
            )}
        >
            {icon ? (
                <div className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--bg-subtle)] text-[var(--text-muted)]">
                    {icon}
                </div>
            ) : null}
            <div className="space-y-1">
                <p className="text-sm font-semibold text-[var(--text-primary)]">{title}</p>
                {description ? (
                    <p className="max-w-sm text-xs leading-relaxed text-[var(--text-secondary)]">
                        {description}
                    </p>
                ) : null}
            </div>
            {action ? <div className="mt-1">{action}</div> : null}
        </div>
    );
}
