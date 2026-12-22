import type { ButtonHTMLAttributes } from "react";
import { cn } from "../../lib/cn.js";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "xs" | "sm" | "md" | "icon-xs" | "icon-sm";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
    variant?: ButtonVariant;
    size?: ButtonSize;
}

const variantClasses: Record<ButtonVariant, string> = {
    primary:
        "bg-[var(--accent)] text-white shadow-xs hover:bg-[var(--accent-hover)] disabled:opacity-50 disabled:cursor-not-allowed",
    secondary:
        "bg-[var(--bg-surface)] text-[var(--text-primary)] border border-[var(--border-default)] shadow-xs hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] disabled:opacity-50 disabled:cursor-not-allowed",
    ghost: "bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50 disabled:cursor-not-allowed",
    danger: "bg-red-50 text-[var(--danger)] border border-red-200 hover:bg-red-100 disabled:opacity-50 disabled:cursor-not-allowed",
};

const sizeClasses: Record<ButtonSize, string> = {
    xs: "h-7 px-2.5 text-xs gap-1.5 rounded-md",
    sm: "h-8 px-3 text-[13px] gap-1.5 rounded-lg",
    md: "h-9 px-4 text-sm gap-2 rounded-lg",
    "icon-xs": "h-7 w-7 p-0 rounded-md",
    "icon-sm": "h-8 w-8 p-0 rounded-lg",
};

export function Button({
    variant = "primary",
    size = "sm",
    className,
    type = "button",
    ...props
}: ButtonProps) {
    return (
        <button
            type={type}
            className={cn(
                "inline-flex shrink-0 items-center justify-center font-medium transition-colors cursor-pointer whitespace-nowrap",
                sizeClasses[size],
                variantClasses[variant],
                className,
            )}
            {...props}
        />
    );
}
