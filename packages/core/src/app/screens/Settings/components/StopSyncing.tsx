import { Trans } from "@lingui/react/macro";
import { type FormEvent, useState } from "react";
import { useVaultActions } from "../../../../hooks/useVault";
import { ReauthField } from "../../../components/ReauthField";
import { Button } from "../../../components/ui/button";
import { InlineConfirm } from "../../../components/ui/inline-confirm";
import { useReauth } from "../../../hooks/useReauth";

/**
 * Leave the sync group, asked for in place. `asks`: this device syncs with others, so it takes the
 * master password too. One that syncs with nobody has nothing to cut off, and is the way back for
 * someone who can't answer: removed from another device, it stops here without being asked.
 */
export function StopSyncing({
	asks,
	armed,
	onArmedChange,
	onStop,
}: {
	asks: boolean;
	armed: boolean;
	onArmedChange: (armed: boolean) => void;
	onStop: () => Promise<void>;
}) {
	const { reauthorize } = useVaultActions();
	const reauth = useReauth();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const note = <Trans>Stops syncing this device. Nothing is deleted.</Trans>;
	const close = () => {
		onArmedChange(false);
		reauth.reset();
		setError(null);
	};

	if (!armed || !asks) {
		return (
			<InlineConfirm
				align="start"
				variant="destructiveOutline"
				armed={armed}
				onArmedChange={onArmedChange}
				confirmLabel={<Trans>Stop syncing</Trans>}
				onConfirm={onStop}
				note={note}
				trigger={(arm) => (
					<button
						type="button"
						onClick={arm}
						className="text-sm font-medium text-destructive hover:underline underline-offset-2"
					>
						<Trans>Stop syncing this device</Trans>
					</button>
				)}
			/>
		);
	}

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		if (busy || !reauth.ready) return;
		setBusy(true);
		setError(null);
		try {
			await reauthorize(reauth.auth());
			await onStop();
			close();
		} catch (err) {
			if (!reauth.takeError(err)) setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};
	return (
		<form className="space-y-2" noValidate onSubmit={(e) => void submit(e)}>
			<p className="text-xs text-muted-foreground">{note}</p>
			<ReauthField reauth={reauth} autoFocus disabled={busy} />
			{error && (
				<p role="alert" className="text-xs text-destructive">
					{error}
				</p>
			)}
			{(reauth.error || error) && (
				<p className="text-xs text-muted-foreground">
					<Trans>Can't confirm? Remove this device from another one instead.</Trans>
				</p>
			)}
			<div className="flex flex-wrap items-center gap-2">
				<Button variant="secondary" size="sm" onClick={close} disabled={busy}>
					<Trans>Cancel</Trans>
				</Button>
				<Button
					type="submit"
					variant="destructiveOutline"
					size="sm"
					disabled={busy || !reauth.ready}
				>
					<Trans>Stop syncing</Trans>
				</Button>
			</div>
		</form>
	);
}
