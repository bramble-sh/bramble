import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowLeft, Loader2 } from "lucide-react";
import { useState } from "react";
import type { BackupAsks, BackupKey } from "../../../../backup/open-with";
import { Button } from "../../../components/ui/button";
import { useVaultKey, VaultKeyFields } from "../../../components/VaultKeyFields";
import { Header } from "./Header";
import { Shell } from "./Shell";

/** What opens a picked .bramble: an export's password, or whatever opens the vault a backup is of. */
export function BrambleUnlock({
	asks,
	onOpen,
	onBack,
}: {
	asks: BackupAsks;
	onOpen: (key: BackupKey) => Promise<void>;
	onBack: () => void;
}) {
	const { t } = useLingui();
	const vaultKey = useVaultKey(asks);
	const [busy, setBusy] = useState(false);

	const submit = async (e: React.SyntheticEvent) => {
		e.preventDefault();
		const key = vaultKey.take();
		if (!key) return;
		setBusy(true);
		try {
			await onOpen(key);
		} catch (err) {
			vaultKey.takeError(err, t`Couldn't open this file.`);
		} finally {
			setBusy(false);
		}
	};

	return (
		<Shell>
			<Header subtitle={t`Open your .bramble file`} />
			<form onSubmit={submit} className="space-y-3">
				<VaultKeyFields
					input={vaultKey}
					passwordLabel={
						asks.secondFactors
							? t`Backup's master password`
							: t`Password for the file (a backup's is its master password)`
					}
					busy={busy}
				/>
				<div className="pt-1 flex flex-wrap items-center justify-between gap-3">
					<Button
						variant="text"
						size="none"
						onClick={onBack}
						disabled={busy}
						className="gap-1.5 px-2 py-1 text-sm"
					>
						<ArrowLeft className="w-3.5 h-3.5" />
						<Trans>Back</Trans>
					</Button>
					<Button
						type="submit"
						variant="primary"
						size="none"
						className="px-4 py-2 text-sm font-semibold"
						disabled={busy || !vaultKey.secret}
					>
						{busy ? (
							<>
								<Loader2 className="w-3.5 h-3.5 animate-spin" />
								<Trans>Opening…</Trans>
							</>
						) : (
							<Trans>Open file</Trans>
						)}
					</Button>
				</div>
			</form>
		</Shell>
	);
}
