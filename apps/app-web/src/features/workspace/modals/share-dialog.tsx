import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
    remixAssetsResponseSchema,
    shareDetailResponseSchema,
    shareExpiryPresets,
    type ShareExpiryPreset,
} from "@app-builder/contracts";
import { Button } from "../../../components/ui/button.js";
import { Modal } from "../../../components/ui/modal.js";
import { Select } from "../../../components/ui/select.js";
import { useI18n } from "../../../i18n/i18n-context.js";
import { apiRequest } from "../../../lib/api-client.js";
import { errorCode } from "../../../lib/error-messages.js";
import { queryKeys } from "../../../lib/query-keys.js";
import { randomUuid } from "../../../lib/uuid.js";

type ShareCommand =
    | { kind: "create"; expiresIn: ShareExpiryPreset }
    | { kind: "revoke" | "enableRemix" | "disableRemix" }
    | { kind: "asset"; assetId: string; granted: boolean };

type AssetList = ReturnType<typeof remixAssetsResponseSchema.parse>;

function useShareState(projectId: string, versionId: string) {
    const client = useQueryClient();
    const path = `/api/v1/projects/${encodeURIComponent(projectId)}`;
    const share = useQuery({
        queryKey: queryKeys.share(projectId),
        queryFn: async ({ signal }) =>
            (
                await apiRequest(path + "/share", {
                    signal,
                    schema: shareDetailResponseSchema.nullable(),
                })
            ).data,
    });
    const assets = useQuery({
        queryKey: queryKeys.remixAssets(projectId, versionId),
        enabled: Boolean(versionId && share.data),
        queryFn: async ({ signal }) =>
            (
                await apiRequest(`${path}/versions/${encodeURIComponent(versionId)}/remix-assets`, {
                    signal,
                    schema: remixAssetsResponseSchema,
                })
            ).data,
    });
    return { share, assets, client, path };
}

function executeShareCommand(path: string, versionId: string, command: ShareCommand, key: string) {
    switch (command.kind) {
        case "create":
            return apiRequest(path + "/share", {
                method: "POST",
                body: { expiresIn: command.expiresIn },
                idempotencyKey: key,
            });
        case "revoke":
            return apiRequest(path + "/share", { method: "DELETE" });
        case "enableRemix":
            return apiRequest(path + "/share/remix-grant", {
                method: "POST",
                body: { versionId },
                idempotencyKey: key,
            });
        case "disableRemix":
            return apiRequest(path + "/share/remix-grant", { method: "DELETE" });
        case "asset":
            return apiRequest(
                `${path}/assets/${encodeURIComponent(command.assetId)}/redistribution-grant`,
                {
                    method: "PUT",
                    body: { granted: command.granted },
                },
            );
    }
}

function useShareDialog(projectId: string, versionId: string) {
    const state = useShareState(projectId, versionId);
    const retry = useRef<{ command: string; key: string } | null>(null);
    const mutation = useMutation({
        mutationFn: (command: ShareCommand) => {
            const payload = JSON.stringify(command);
            if (retry.current?.command !== payload) {
                retry.current = { command: payload, key: randomUuid() };
            }
            return executeShareCommand(state.path, versionId, command, retry.current.key);
        },
        onSuccess: async () => {
            retry.current = null;
            await Promise.all([
                state.client.invalidateQueries({ queryKey: queryKeys.share(projectId) }),
                state.client.invalidateQueries({
                    queryKey: queryKeys.remixAssets(projectId, versionId),
                }),
                state.client.invalidateQueries({ queryKey: queryKeys.projectSnapshot(projectId) }),
                state.client.invalidateQueries({ queryKey: ["projects"] }),
            ]);
        },
    });
    return { ...state, mutation };
}

function ShareLink({ url }: { url: string }) {
    const { t } = useI18n();
    const [copied, setCopied] = useState(false);
    return (
        <div className="flex flex-wrap items-center gap-2">
            <a href={url} target="_blank" rel="noreferrer" className="break-all underline">
                {url}
            </a>
            <Button
                variant="secondary"
                onClick={() =>
                    void navigator.clipboard?.writeText(url).then(
                        () => setCopied(true),
                        () => setCopied(false),
                    )
                }
            >
                {copied ? t.common.copied : t.sharing.shareCopyLink}
            </Button>
        </div>
    );
}

function CreateShareForm({
    hasVersion,
    busy,
    onCreate,
}: {
    hasVersion: boolean;
    busy: boolean;
    onCreate: (expiresIn: ShareExpiryPreset) => void;
}) {
    const { t } = useI18n();
    const [expiry, setExpiry] = useState<ShareExpiryPreset>("7d");
    const options = {
        "1d": t.sharing.expiry1d,
        "7d": t.sharing.expiry7d,
        "30d": t.sharing.expiry30d,
        never: t.sharing.expiryNever,
    };
    const selectOptions = shareExpiryPresets.map((value) => ({
        value,
        label: options[value],
    }));
    return (
        <div className="flex flex-wrap items-end gap-2">
            <div className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-[var(--text-secondary)]">
                    {t.sharing.expiryLabel}
                </span>
                <Select
                    ariaLabel={t.sharing.expiryLabel}
                    value={expiry}
                    onValueChange={setExpiry}
                    options={selectOptions}
                    size="sm"
                    className="min-w-32"
                />
            </div>
            <Button size="sm" disabled={!hasVersion || busy} onClick={() => onCreate(expiry)}>
                {t.workspace.shareCreateButton}
            </Button>
        </div>
    );
}

function ShareLinkControls({
    state,
    hasVersion,
}: {
    state: ReturnType<typeof useShareDialog>;
    hasVersion: boolean;
}) {
    const { t } = useI18n();
    const { share, mutation } = state;
    if (share.isPending) return <p role="status">{t.common.loading}</p>;
    if (share.isError)
        return <p role="alert">{t.errors[errorCode(share.error) ?? "INTERNAL_ERROR"]}</p>;
    if (share.data) {
        return (
            <div className="space-y-2">
                <ShareLink url={share.data.shareUrl} key={share.data.shareUrl} />
                <p className="text-sm">
                    {share.data.expiresAt
                        ? new Date(share.data.expiresAt).toLocaleString()
                        : t.sharing.expiryNever}
                </p>
                <Button
                    variant="danger"
                    disabled={mutation.isPending}
                    onClick={() => mutation.mutate({ kind: "revoke" })}
                >
                    {t.sharing.revokeShareButton}
                </Button>
            </div>
        );
    }
    return (
        <CreateShareForm
            hasVersion={hasVersion}
            busy={mutation.isPending}
            onCreate={(expiresIn) => mutation.mutate({ kind: "create", expiresIn })}
        />
    );
}

function RemixAssetRow({
    asset,
    busy,
    onToggle,
}: {
    asset: AssetList["assets"][number];
    busy: boolean;
    onToggle: (granted: boolean) => void;
}) {
    const { t } = useI18n();
    return (
        <label className="flex gap-2 text-sm">
            <input
                type="checkbox"
                checked={asset.redistributionGranted}
                disabled={busy}
                onChange={(event) => onToggle(event.target.checked)}
            />
            <span className="break-all">
                {asset.filename} ·{" "}
                {asset.isRequiredForRuntime
                    ? t.sharing.remixAssetRequired
                    : t.sharing.remixAssetOptional}
            </span>
        </label>
    );
}

function RemixGrantControls({
    data,
    mutation,
}: {
    data: AssetList;
    mutation: ReturnType<typeof useShareDialog>["mutation"];
}) {
    const { t } = useI18n();
    const missing = data.missingRequiredAssetIds.length > 0;
    return (
        <section className="space-y-2 border-t border-[var(--border-default)] pt-3">
            <h3 className="font-medium">{t.sharing.remixAssetsTitle}</h3>
            <p className="text-sm text-[var(--text-secondary)]">{t.workspace.remixPolicyLabel}</p>
            {data.assets.map((asset) => (
                <RemixAssetRow
                    key={asset.assetId}
                    asset={asset}
                    busy={mutation.isPending}
                    onToggle={(granted) =>
                        mutation.mutate({ kind: "asset", assetId: asset.assetId, granted })
                    }
                />
            ))}
            {missing ? (
                <p role="status" className="text-sm">
                    {t.sharing.remixGrantMissingHint}
                </p>
            ) : null}
            <Button
                variant={data.remixEnabled ? "secondary" : "primary"}
                disabled={mutation.isPending || (missing && !data.remixEnabled)}
                onClick={() =>
                    mutation.mutate({ kind: data.remixEnabled ? "disableRemix" : "enableRemix" })
                }
            >
                {data.remixEnabled
                    ? t.workspace.disableVisitorRemix
                    : t.sharing.remixPerVersionLabel}
            </Button>
        </section>
    );
}

export function ShareDialog({
    projectId,
    versionId,
    onClose,
}: {
    projectId: string;
    versionId: string | null;
    onClose: () => void;
}) {
    const { t } = useI18n();
    const state = useShareDialog(projectId, versionId ?? "");
    return (
        <Modal open title={t.sharing.shareModalTitle} closeLabel={t.common.close} onClose={onClose}>
            <div className="space-y-4">
                <ShareLinkControls state={state} hasVersion={Boolean(versionId)} />
                {state.assets.data && state.share.data ? (
                    <RemixGrantControls data={state.assets.data} mutation={state.mutation} />
                ) : null}
                {state.assets.isError || state.mutation.isError ? (
                    <p role="alert">
                        {
                            t.errors[
                                errorCode(state.assets.error ?? state.mutation.error) ??
                                    "INTERNAL_ERROR"
                            ]
                        }
                    </p>
                ) : null}
            </div>
        </Modal>
    );
}
