import { Trans, useLingui } from "@lingui/react/macro";
import { History, ShieldAlert, X } from "lucide-react";
import { Button } from "./ui/button";

/** The open vault's file turned out older than the last one saved here (vault/slot-mark): saves
 * are refused. The vault stays open, so nothing it holds is lost; locking leads to the choice. Not
 * closable. Styled like UpdateCard. */
export function OlderFileCard({ onLock }: { onLock(): void }) {
	return (
		<div className="relative shrink-0 mt-3 rounded-lg border border-border bg-muted/40 p-3 space-y-2">
			<p className="flex items-center gap-1.5 text-sm">
				<ShieldAlert className="w-4 h-4 shrink-0 text-destructive" />
				<Trans>
					This vault's file is older than the last one saved on this device, so nothing is being
					saved.
				</Trans>
			</p>
			<Button variant="primary" size="sm" onClick={onLock}>
				<Trans context="lock the vault">Lock</Trans>
			</Button>
		</div>
	);
}

/** A damaged vault file was replaced by the copy saved before it, so the last save may be gone. */
export function RestoredCopyCard({ onClose }: { onClose(): void }) {
	const { t } = useLingui();
	return (
		<div className="relative shrink-0 mt-3 rounded-lg border border-border bg-muted/40 p-3">
			<Button
				variant="ghost"
				size="none"
				onClick={onClose}
				aria-label={t`Dismiss`}
				className="absolute top-1.5 inset-e-1.5 p-1.5 text-muted-foreground"
			>
				<X className="w-3.5 h-3.5" />
			</Button>
			<p className="flex items-center gap-1.5 pe-6 text-sm">
				<History className="w-4 h-4 shrink-0 text-primary" />
				<Trans>
					This vault's file was damaged, so its previous copy was opened. Your last change may be
					missing.
				</Trans>
			</p>
		</div>
	);
}
