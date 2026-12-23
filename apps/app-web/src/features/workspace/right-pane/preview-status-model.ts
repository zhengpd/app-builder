export interface PreviewBannerLabels {
    readonly stateStartingTitle: string;
    readonly stateStartingHint: string;
    readonly stateFailedTitle: string;
    readonly failedRetryHint: string;
    readonly stateExpiredTitle: string;
    readonly expiredRefreshButton: string;
    readonly stateRevokedTitle: string;
}

export type PreviewBannerModel =
    | { kind: "hidden" }
    | { kind: "loading"; label: string; hint?: string }
    | { kind: "failed"; title: string; hint: string; canRetry: boolean }
    | { kind: "expiredAction"; title: string; canRetry: boolean }
    | { kind: "revoked"; title: string };

export function previewBannerModel(
    status: string | undefined,
    expiredRenewed: boolean,
    labels: PreviewBannerLabels,
): PreviewBannerModel {
    if (status === "sleeping" || status === "starting") {
        return {
            kind: "loading",
            label: labels.stateStartingTitle,
            hint: labels.stateStartingHint,
        };
    }
    if (status === "expired") {
        return expiredRenewed
            ? { kind: "expiredAction", title: labels.stateExpiredTitle, canRetry: true }
            : { kind: "loading", label: labels.expiredRefreshButton };
    }
    if (status === "failed") {
        return {
            kind: "failed",
            title: labels.stateFailedTitle,
            hint: labels.failedRetryHint,
            canRetry: true,
        };
    }
    if (status === "revoked") {
        return { kind: "revoked", title: labels.stateRevokedTitle };
    }
    return { kind: "hidden" };
}
