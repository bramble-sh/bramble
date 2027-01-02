import { useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { useVault } from "../../../../hooks/useVault";
import { Button } from "../../../components/ui/button";
import { useVaultKey, VaultKeyFields } from "../../../components/VaultKeyFields";
import { Header } from "./Header";
import { Shell } from "./Shell";

export function UnlockGate() {
	const { t } = useLingui();
	const { unlock, unlockWithRecoveryCode, hasPasswordSlot, secondFactors, hasRecoveryCode } =
		useVault();
	const vaultKey = useVaultKey({
		// A vault file that can't be read until a click allows it hasn't said what it takes.
		password: hasPasswordSlot || !hasRecoveryCode,
		secondFactors,
		emergencyCode: hasRecoveryCode,
	});
	const [busy, setBusy] = useState(false);

	const submit = async (e: React.SyntheticEvent) => {
		e.preventDefault();
		const key = vaultKey.take();
		if (!key) return;
		setBusy(true);
		try {
			if ("emergencyCode" in key) await unlockWithRecoveryCode(key.emergencyCode);
			else await unlock(key.password, undefined, key.factor);
		} catch (err) {
			vaultKey.takeError(err, t`Couldn't unlock the vault.`);
		} finally {
			setBusy(false);
		}
	};

	return (
		<Shell>
			<Header subtitle={t`Unlock your vault to import into it`} />
			<form onSubmit={submit} className="space-y-3">
				<VaultKeyFields input={vaultKey} passwordLabel={t`Master password`} busy={busy} />
				<Button
					type="submit"
					variant="primary"
					size="none"
					fullWidth
					disabled={busy || !vaultKey.secret}
					className="mt-1 py-2.5 text-base font-semibold"
				>
					{busy ? t`Unlocking…` : t`Unlock`}
				</Button>
			</form>
		</Shell>
	);
}
