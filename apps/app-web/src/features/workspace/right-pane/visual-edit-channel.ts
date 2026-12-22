import { useEffect, useRef, useState, type RefObject } from "react";
import { randomUuid } from "../../../lib/uuid.js";
import type { visualEditRefSchema } from "@app-builder/contracts";

export type LocatedElement = ReturnType<typeof visualEditRefSchema.parse>;

export interface CaptureRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface CaptureResult {
    dataUrl: string;
    rect: CaptureRect;
}

const channel = "ab.visual_edit.v1";

function object(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

function getRect(value: unknown): CaptureRect | null {
    const rect = object(value);
    if (
        typeof rect?.x !== "number" ||
        typeof rect.y !== "number" ||
        typeof rect.width !== "number" ||
        typeof rect.height !== "number"
    ) {
        return null;
    }
    const { x, y, width, height } = rect;
    return [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0
        ? { x, y, width, height }
        : null;
}

function getCapture(value: unknown): CaptureResult | null {
    const result = object(value);
    const rect = getRect(result?.rect);
    const dataUrl = result?.dataUrl;
    if (
        typeof dataUrl !== "string" ||
        dataUrl.length > 14_000_030 ||
        !dataUrl.startsWith("data:image/png;base64,") ||
        !rect
    )
        return null;
    return { dataUrl, rect };
}

interface ChannelOptions {
    iframe: RefObject<HTMLIFrameElement | null>;
    origin: string;
    previewId: string;
    onLocate: (element: unknown) => void;
}

export function useVisualEditChannel({ iframe, origin, previewId, onLocate }: ChannelOptions) {
    const [mode, setMode] = useState(false);
    const [capture, setCapture] = useState<CaptureResult | null>(null);
    const nonce = useRef(randomUuid());
    const requested = useRef(false);
    const modeEnabled = useRef(false);
    useEffect(() => {
        const receive = (event: MessageEvent) => {
            const data = object(event.data);
            if (
                event.origin !== origin ||
                event.source !== iframe.current?.contentWindow ||
                data?.channel !== channel ||
                data.previewId !== previewId ||
                data.nonce !== nonce.current
            )
                return;
            if (data.type === "ab:element_selected" && modeEnabled.current) onLocate(data.payload);
            if (data.type === "ab:region_capture_result" && requested.current) {
                const result = getCapture(data.payload);
                if (result) {
                    requested.current = false;
                    setCapture(result);
                }
            }
        };
        window.addEventListener("message", receive);
        return () => window.removeEventListener("message", receive);
    }, [iframe, origin, previewId, onLocate]);

    function send(type: string, payload: object) {
        iframe.current?.contentWindow?.postMessage(
            { channel, previewId, nonce: nonce.current, type, payload },
            origin,
        );
    }
    function changeMode(enabled: boolean) {
        setMode(enabled);
        modeEnabled.current = enabled;
        send("ab:toggle_select_mode", { enabled });
    }
    function captureRegion(rect: CaptureRect) {
        requested.current = true;
        send("ab:request_region_capture", { rect });
    }
    return { mode, changeMode, captureRegion, capture, setCapture };
}
