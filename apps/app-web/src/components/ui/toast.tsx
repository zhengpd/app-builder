import {
    createContext,
    useCallback,
    useContext,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/cn.js";

export type ToastTone = "info" | "success" | "warning" | "danger";

export interface ToastInput {
    message: string;
    tone?: ToastTone;
    durationMs?: number;
}

interface ToastEntry extends Required<Omit<ToastInput, "durationMs">> {
    id: number;
}

export interface ToastContextValue {
    push: (toast: ToastInput) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const toneClasses: Record<ToastTone, string> = {
    info: "border-[var(--info)] bg-[var(--bg-surface)] text-[var(--text-primary)]",
    success: "border-[var(--success)] bg-[var(--bg-surface)] text-[var(--text-primary)]",
    warning: "border-[var(--warning)] bg-[var(--bg-surface)] text-[var(--text-primary)]",
    danger: "border-[var(--danger)] bg-[var(--bg-surface)] text-[var(--text-primary)]",
};

export function ToastProvider({ children }: { children: ReactNode }) {
    const [toasts, setToasts] = useState<ToastEntry[]>([]);
    const nextId = useRef(1);

    const push = useCallback((toast: ToastInput) => {
        const id = nextId.current;
        nextId.current += 1;
        const entry: ToastEntry = {
            id,
            message: toast.message,
            tone: toast.tone ?? "info",
        };
        setToasts((prev) => [...prev.slice(-3), entry]);
        const duration = toast.durationMs ?? 4000;
        setTimeout(() => {
            setToasts((prev) => prev.filter((t) => t.id !== id));
        }, duration);
    }, []);

    const value = useMemo(() => ({ push }), [push]);

    return (
        <ToastContext.Provider value={value}>
            {children}
            {createPortal(
                <div
                    aria-live="polite"
                    role="status"
                    className="pointer-events-none fixed bottom-4 right-4 z-[60] flex flex-col gap-2"
                >
                    {toasts.map((toast) => (
                        <div
                            key={toast.id}
                            data-testid="toast"
                            className={cn(
                                "pointer-events-auto max-w-sm rounded-lg border-l-4 px-4 py-3 text-xs shadow-lg",
                                toneClasses[toast.tone],
                            )}
                        >
                            {toast.message}
                        </div>
                    ))}
                </div>,
                document.body,
            )}
        </ToastContext.Provider>
    );
}

export function useToast(): ToastContextValue {
    const ctx = useContext(ToastContext);
    if (!ctx) {
        throw new Error("useToast must be used inside ToastProvider");
    }
    return ctx;
}
