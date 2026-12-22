import { ApiClientError } from "./api-client.js";

export interface UploadProgress {
    loaded: number;
    total: number;
    percent: number;
}

export interface ApiUploadOptions {
    fieldName?: string;
    onProgress?: (progress: UploadProgress) => void;
    signal?: AbortSignal;
    idempotencyKey?: string;
}

export interface ApiProgressOptions {
    onProgress?: (progress: UploadProgress) => void;
    signal?: AbortSignal;
    idempotencyKey?: string;
}

function parseUploadError(xhr: XMLHttpRequest): ApiClientError {
    try {
        const raw = JSON.parse(xhr.responseText) as {
            error?: { code?: string; message?: string; retryable?: boolean };
        };
        if (raw.error?.code) {
            return new ApiClientError({
                status: xhr.status,
                code: raw.error.code as ApiClientError["code"],
                message: raw.error.message ?? "Upload failed",
                retryable: raw.error.retryable ?? false,
            });
        }
    } catch {
        // fall through to generic error
    }
    return new ApiClientError({
        status: xhr.status || 0,
        code: "INTERNAL_ERROR",
        message: xhr.statusText || "Upload failed",
        retryable: xhr.status >= 500 || xhr.status === 0,
    });
}

function openPostXhr(path: string, idempotencyKey?: string): XMLHttpRequest {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    xhr.withCredentials = true;
    xhr.setRequestHeader("Accept", "application/json");
    if (idempotencyKey) {
        xhr.setRequestHeader("Idempotency-Key", idempotencyKey);
    }
    return xhr;
}

function bindXhrOutcome<T>(
    xhr: XMLHttpRequest,
    resolve: (value: T) => void,
    reject: (error: ApiClientError) => void,
): void {
    xhr.addEventListener("load", () => {
        if (xhr.status >= 200 && xhr.status < 300) {
            try {
                resolve((JSON.parse(xhr.responseText) as { data: T }).data);
            } catch {
                reject(
                    new ApiClientError({
                        status: xhr.status,
                        code: "INTERNAL_ERROR",
                        message: "Invalid upload response",
                    }),
                );
            }
            return;
        }
        reject(parseUploadError(xhr));
    });
    xhr.addEventListener("error", () => reject(parseUploadError(xhr)));
    xhr.addEventListener("abort", () =>
        reject(
            new ApiClientError({ status: 0, code: "INTERNAL_ERROR", message: "Upload aborted" }),
        ),
    );
}

function sendXhr<T>(
    xhr: XMLHttpRequest,
    body: FormData | string,
    options: ApiProgressOptions,
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        xhr.upload.addEventListener("progress", (ev) => {
            if (ev.lengthComputable) {
                options.onProgress?.({
                    loaded: ev.loaded,
                    total: ev.total,
                    percent: Math.round((ev.loaded / ev.total) * 100),
                });
            }
        });
        bindXhrOutcome(xhr, resolve, reject);
        options.signal?.addEventListener("abort", () => xhr.abort());
        xhr.send(body);
    });
}

/** Multipart upload with progress (fetch cannot report upload progress). */
export function apiUpload<T>(path: string, file: File, options: ApiUploadOptions = {}): Promise<T> {
    const xhr = openPostXhr(path, options.idempotencyKey);
    const form = new FormData();
    form.append(options.fieldName ?? "file", file);
    return sendXhr<T>(xhr, form, options);
}

/** JSON POST with real upload progress via XHR (for base64 asset payloads). */
export function apiRequestWithProgress<T>(
    path: string,
    body: unknown,
    options: ApiProgressOptions = {},
): Promise<T> {
    const xhr = openPostXhr(path, options.idempotencyKey);
    xhr.setRequestHeader("Content-Type", "application/json");
    return sendXhr<T>(xhr, JSON.stringify(body), options);
}

/** Download a binary endpoint (e.g. version export ZIP) and trigger save. */
export async function apiDownload(
    path: string,
    options: { method?: "GET" | "POST"; body?: unknown; filename?: string } = {},
): Promise<void> {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) {
        headers["Content-Type"] = "application/json";
    }
    const response = await fetch(path, {
        method: options.method ?? "GET",
        credentials: "include",
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    if (!response.ok) {
        throw new ApiClientError({
            status: response.status,
            code: "INTERNAL_ERROR",
            message: response.statusText || "Download failed",
            retryable: response.status >= 500,
        });
    }
    const blob = await response.blob();
    const disposition = response.headers.get("Content-Disposition") ?? "";
    const match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    const filename = options.filename ?? (match ? decodeURIComponent(match[1]!) : "download");
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
}
