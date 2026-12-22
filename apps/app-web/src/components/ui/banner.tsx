import type { ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "../../lib/cn.js";

export type BannerTone = "info" | "warning" | "danger" | "success";

export interface BannerProps {
    tone?: BannerTone;
    children: ReactNode;
    action?: ReactNode;
    onDismiss?: () => void;
    dismissLabel?: string;
    className?: string;
    testId?: string;
}

const toneClasses: Record<BannerTone, string> = {
    info: "border-[var(--info)] bg-[var(--accent-subtle)] text-[var(--text-primary)]",
    warning: "border-[var(--warning)] bg-amber-50 text-[var(--text-primary)]",
    danger: "border-[var(--danger)] bg-red-50 text-[var(--text-primary)]",
    success: "border-[var(--success)] bg-green-50 text-[var(--text-primary)]",
};

export function Banner({
    tone = "info",
    children,
    action,
    onDismiss,
    dismissLabel,
    className,
    testId,
}: BannerProps) {
    return (
        <div
            role="status"
            data-testid={testId}
            className={cn(
                "flex items-center gap-3 border-l-4 px-4 py-2 text-xs",
                toneClasses[tone],
                className,
            )}
        >
            <div className="flex-1">{children}</div>
            {action}
            {onDismiss ? (
                <button
                    type="button"
                    aria-label={dismissLabel}
                    onClick={onDismiss}
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-black/5 cursor-pointer"
                >
                    <X className="h-3.5 w-3.5" />
                </button>
            ) : null}
        </div>
    );
}
