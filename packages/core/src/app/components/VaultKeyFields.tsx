import { Trans, useLingui } from "@lingui/react/macro";
import { LifeBuoy, LockIcon } from "lucide-react";
import { useState } from "react";
import type { BackupAsks, BackupKey } from "../../backup/open-with";
import { CryptoErrorText } from "./CryptoErrorText";
import { SecondFactorFields, type SecondFactorInput, useSecondFactor } from "./SecondFactorFields";
import { Button } from "./ui/button";
import { PasswordField } from "./ui/password-field";

export interface VaultKeyInput {
	/** False when nothing that opens the vault can be given in this app. */
	possible: boolean;
	byCode: boolean;
	/** Both ways work here, so the user can turn one into the other. */
	choice: boolean;
	setByCode(on: boolean): void;
	/** The master password or the emergency code, whichever is asked for. */
	secret: string;
	setSecret(secret: string): void;
	factor: SecondFactorInput;
	error: string | null;
	/** What was given, or undefined after saying what's missing. */
	take(): BackupKey | undefined;
	refuse(message: string): void;
	/** Shows what went wrong beside what it's about; a raw message is worded by the field. */
	takeError(e: unknown, fallback: string): void;
}

/** What opens a vault, or a backup of one: its master password with any second factor, or its
 * emergency code. */
export function useVaultKey(asks: BackupAsks | null): VaultKeyInput {
	const factor = useSecondFactor(asks?.secondFactors ?? null);
	const password = asks?.password === true && !factor.blocked;
	const code = asks?.emergencyCode === true;
	const [chosen, setChosen] = useState(false);
	const byCode = code && (chosen || !password);
	const [secret, setSecret] = useState("");
	const [error, setError] = useState<string | null>(null);
	return {
		possible: password || code,
		byCode,
		choice: password && code,
		setByCode(on) {
			setChosen(on);
			setSecret("");
			setError(null);
		},
		secret,
		setSecret(next) {
			setSecret(next);
			setError(null);
		},
		factor,
		error,
		take() {
			setError(null);
			if (!secret) return undefined;
			if (byCode) return { emergencyCode: secret };
			const given = factor.take();
			if (given === undefined) return undefined;
			return { password: secret, ...(given ? { factor: given } : {}) };
		},
		refuse: setError,
		takeError(e, fallback) {
			if (!byCode && factor.takeError(e)) return;
			setError(e instanceof Error ? e.message : fallback);
		},
	};
}

export function VaultKeyFields({
	input,
	passwordLabel,
	busy,
}: {
	input: VaultKeyInput;
	passwordLabel: string;
	busy: boolean;
}) {
	const { t } = useLingui();
	const { byCode } = input;
	if (!input.possible) {
		return (
			<p className="text-sm text-destructive">
				<Trans>
					The second factor this needs doesn't work here, and there's no emergency code. Update
					Bramble, or try another device.
				</Trans>
			</p>
		);
	}
	return (
		<>
			<PasswordField
				key={byCode ? "code" : "password"}
				label={byCode ? t`Emergency code` : passwordLabel}
				startAdornment={
					byCode ? <LifeBuoy className="w-4 h-4" /> : <LockIcon className="w-4 h-4" />
				}
				className={byCode ? "font-mono" : undefined}
				autoFocus
				value={input.secret}
				onChange={(e) => input.setSecret(e.target.value)}
				error={input.error ? <CryptoErrorText message={input.error} /> : undefined}
			/>
			{!byCode && <SecondFactorFields input={input.factor} busy={busy} />}
			{input.choice && (
				<Button
					variant="text"
					size="none"
					onClick={() => input.setByCode(!byCode)}
					disabled={busy}
					className="py-0.5 text-xs"
				>
					{byCode ? <Trans>Use master password</Trans> : <Trans>Use emergency code instead</Trans>}
				</Button>
			)}
		</>
	);
}
