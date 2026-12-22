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
                "flex h-full flex-col items-center justify-center gap-2 p-8 text-center",
                className,
            )}
        >
            {icon ? <div className="text-[var(--text-muted)]">{icon}</div> : null}
            <p className="text-sm font-medium text-[var(--text-primary)]">{title}</p>
            {description ? (
                <p className="max-w-sm text-xs text-[var(--text-secondary)]">{description}</p>
            ) : null}
            {action ? <div className="mt-2">{action}</div> : null}
        </div>
    );
}
