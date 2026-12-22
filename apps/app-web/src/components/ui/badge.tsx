import type { HTMLAttributes } from "react";
import { cn } from "../../lib/cn.js";

export type BadgeTone = "neutral" | "accent" | "success";

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
    tone?: BadgeTone;
}

const toneClasses: Record<BadgeTone, string> = {
    neutral: "bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-default)]",
    accent: "bg-[var(--accent-subtle)] text-[var(--accent)] border-blue-200",
    success: "bg-green-50 text-[var(--success)] border-green-200",
};

export function Badge({ tone = "neutral", className, ...props }: BadgeProps) {
    return (
        <span
            className={cn(
                "inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium",
                toneClasses[tone],
                className,
            )}
            {...props}
        />
    );
}
