import type { HTMLAttributes } from "react";
import { cn } from "../../lib/cn.js";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
    tone?: BadgeTone;
}

const toneClasses: Record<BadgeTone, string> = {
    neutral: "bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-default)]",
    accent: "bg-[var(--accent-subtle)] text-[var(--accent)] border-blue-200/80",
    success: "bg-emerald-50 text-[var(--success)] border-emerald-200/80",
    warning: "bg-amber-50 text-[var(--warning)] border-amber-200/80",
    danger: "bg-red-50 text-[var(--danger)] border-red-200/80",
    info: "bg-sky-50 text-[var(--info)] border-sky-200/80",
};

export function Badge({ tone = "neutral", className, ...props }: BadgeProps) {
    return (
        <span
            className={cn(
                "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-4",
                toneClasses[tone],
                className,
            )}
            {...props}
        />
    );
}
