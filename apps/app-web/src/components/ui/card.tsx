import type { HTMLAttributes } from "react";
import { cn } from "../../lib/cn.js";

export function Card({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
    return (
        <div
            className={cn(
                "rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-xs",
                className,
            )}
            {...props}
        />
    );
}
