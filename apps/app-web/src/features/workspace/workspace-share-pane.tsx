import { useState } from "react";
import { Check, Copy } from "lucide-react";
import type { ShareExpiryPreset } from "@app-builder/contracts";
import { useI18n } from "../../i18n/i18n-context.js";
import { Badge } from "../../components/ui/badge.js";
import { Button } from "../../components/ui/button.js";
import { Card } from "../../components/ui/card.js";
import { Select } from "../../components/ui/select.js";
import type { WorkspaceState } from "./types/workspace-model.js";

function ShareLinkRow({ url }: { url: string }) {
    const { t } = useI18n();
    const [copied, setCopied] = useState(false);

    function handleCopy() {
        void navigator.clipboard?.writeText(url).catch(() => {});
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
    }

    return (
        <div className="flex items-center gap-2">
            <input
                readOnly
                value={url}
                className="flex-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-xs text-[var(--text-primary)]"
            />
            <Button variant="secondary" onClick={handleCopy} className="px-3 py-2 text-xs">
                {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copied ? t.common.copied : t.workspace.shareCopyLink}</span>
            </Button>
        </div>
    );
}

function ShareExpiryField({
    value,
    onChange,
}: {
    value: ShareExpiryPreset;
    onChange: (next: ShareExpiryPreset) => void;
}) {
    const { t } = useI18n();

    return (
        <div className="space-y-1.5">
            <span className="block text-xs font-medium text-[var(--text-secondary)]">
                {t.workspace.shareExpiryLabel}
            </span>
            <Select
                ariaLabel={t.workspace.shareExpiryLabel}
                value={value}
                onValueChange={onChange}
                size="sm"
                className="w-full"
                options={[
                    { value: "1d", label: t.workspace.shareExpiry1d },
                    { value: "7d", label: t.workspace.shareExpiry7d },
                    { value: "30d", label: t.workspace.shareExpiry30d },
                    { value: "never", label: t.workspace.shareExpiryNever },
                ]}
            />
        </div>
    );
}

export function ShareTabPane(props: {
    state: WorkspaceState;
    onChangeExpiry: (expiry: ShareExpiryPreset) => void;
    onToggleShare: () => void;
    onToggleRemix: () => void;
}) {
    const { t } = useI18n();

    return (
        <div className="h-full overflow-y-auto bg-[var(--bg-canvas)] p-6">
            <Card className="mx-auto max-w-xl p-5 space-y-4">
                <div className="flex items-center justify-between">
                    <h2 className="text-base font-semibold text-[var(--text-primary)]">
                        {t.workspace.shareTabTitle}
                    </h2>
                    <Badge tone={props.state.shareActive ? "success" : "neutral"}>
                        {props.state.shareActive
                            ? t.workspace.shareActiveBadge
                            : t.workspace.shareInactiveBadge}
                    </Badge>
                </div>
                <ShareExpiryField value={props.state.shareExpiry} onChange={props.onChangeExpiry} />
                <label className="flex items-start gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
                    <input
                        type="checkbox"
                        checked={props.state.remixEnabled}
                        onChange={props.onToggleRemix}
                        className="mt-0.5"
                    />
                    <span>{t.workspace.remixPolicyLabel}</span>
                </label>
                <ShareLinkRow url={props.state.shareUrl} />
                <Button variant="primary" onClick={props.onToggleShare} className="w-full text-xs">
                    {t.workspace.shareCreateButton}
                </Button>
            </Card>
        </div>
    );
}
