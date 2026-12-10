import { Trans, useLingui } from "@lingui/react/macro";
import { ShieldAlert } from "lucide-react";
import { useState } from "react";
import { useVaultActions } from "../../../hooks/useVault";
import { Button } from "../../components/ui/button";

/** In place of the unlock controls when the vault's file holds unlock methods this device didn't
 * last save (vault/slot-mark). Opening it is the user's call, never made for them. */
export function OlderVaultFile() {
	const { openOlderVaultFile } = useVaultActions();
	const { t } = useLingui();
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);
	const open = async () => {
		setBusy(true);
		setFailed(false);
		try {
			await openOlderVaultFile();
		} catch {
			setFailed(true);
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="rounded-lg border border-border bg-muted/40 p-3 space-y-2 text-sm">
			<p className="flex items-center gap-1.5 font-medium">
				<ShieldAlert className="w-4 h-4 shrink-0 text-destructive" />
				<Trans>This vault's file is older than expected</Trans>
			</p>
			<p className="text-muted-foreground">
				<Trans>
					Its unlock methods aren't the ones last saved on this device. An older copy may have been
					put back to bring back a password or security key you replaced.
				</Trans>
			</p>
			<p className="text-muted-foreground">
				<Trans>If you open it, change your master password and check your security keys.</Trans>
			</p>
			{failed && <p className="text-xs text-destructive">{t`Couldn't open it. Try again.`}</p>}
			<Button variant="secondary" size="sm" fullWidth onClick={() => void open()} disabled={busy}>
				<Trans>Open it anyway</Trans>
			</Button>
		</div>
	);
}
