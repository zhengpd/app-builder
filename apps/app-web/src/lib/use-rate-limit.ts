import { useCallback, useEffect, useRef, useState } from "react";
import { isRateLimited, retryDelayMs } from "./error-messages.js";

export interface RateLimitState {
    /** Remaining cooldown in whole seconds; 0 means not limited. */
    remainingSec: number;
    limited: boolean;
    /** Feed any caught request error; 429 starts the countdown. */
    notifyError: (error: unknown) => void;
    reset: () => void;
}

/** 429 countdown hook: keeps the draft intact and gates resubmission. */
export function useRateLimit(): RateLimitState {
    const [deadline, setDeadline] = useState<number | null>(null);
    const [now, setNow] = useState(() => Date.now());
    const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

    useEffect(() => {
        if (deadline === null) {
            return;
        }
        timerRef.current = setInterval(() => setNow(Date.now()), 250);
        return () => {
            if (timerRef.current !== null) {
                clearInterval(timerRef.current);
                timerRef.current = null;
            }
        };
    }, [deadline]);

    const remainingMs = deadline === null ? 0 : Math.max(0, deadline - now);
    useEffect(() => {
        if (deadline !== null && remainingMs === 0) {
            setDeadline(null);
        }
    }, [deadline, remainingMs]);

    const notifyError = useCallback((error: unknown) => {
        if (isRateLimited(error)) {
            setDeadline(Date.now() + retryDelayMs(error, 3000));
            setNow(Date.now());
        }
    }, []);

    const reset = useCallback(() => setDeadline(null), []);

    return {
        remainingSec: Math.ceil(remainingMs / 1000),
        limited: remainingMs > 0,
        notifyError,
        reset,
    };
}
