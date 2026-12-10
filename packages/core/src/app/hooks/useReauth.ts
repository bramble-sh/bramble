import { useCallback, useState } from "react";
import { useVault } from "../../hooks/useVault";
import { ReauthFailedError, type VaultReauth } from "../../vault/reauth";
import { useWebauthnHandoff } from "./useWebauthnHandoff";

/** What the vault takes as proof: its master password, a tap of one of its keys, or its emergency
 * code (only where it has no master password). */
export type ReauthMode = "password" | "key" | "code";

export interface Reauth {
	mode: ReauthMode;
	/** The typed master password or emergency code. */
	value: string;
	setValue: (value: string) => void;
	error: string | null;
	/** A vault without a master password may use its emergency code instead of a tap. */
	canUseCode: boolean;
	setUseCode: (on: boolean) => void;
	/** A tap here would close this window (Firefox's popup), so the user goes on in one of its own. */
	needsWindow: boolean;
	continueInWindow: () => void;
	/** There is something to submit with. */
	ready: boolean;
	auth: () => VaultReauth;
	/** Show a failed check on the field and return true; false for any other error. */
	takeError: (e: unknown) => boolean;
	reset: () => void;
}

/**
 * The state behind ReauthField: asking again who is at the device before an action an unlocked
 * vault left alone must not allow. useVault's `reauthorize` does the checking; this only collects.
 */
export function useReauth(): Reauth {
	const { hasPasswordSlot, hasRecoveryCode, unlockedWithRecoveryCode } = useVault();
	const { mustHandOff, openWindow } = useWebauthnHandoff();
	const [value, setValue] = useState("");
	const [error, setError] = useState<string | null>(null);
	// Unlocked with the code, the keys are probably gone, so start there.
	const [useCode, setUseCodeState] = useState(unlockedWithRecoveryCode);
	const canUseCode = !hasPasswordSlot && hasRecoveryCode;
	const mode: ReauthMode = hasPasswordSlot ? "password" : canUseCode && useCode ? "code" : "key";
	const needsWindow = mode === "key" && mustHandOff;

	const setUseCode = useCallback((on: boolean) => {
		setUseCodeState(on);
		setValue("");
		setError(null);
	}, []);
	const takeError = useCallback((e: unknown) => {
		if (!(e instanceof ReauthFailedError)) return false;
		setError(e.message);
		return true;
	}, []);
	const reset = useCallback(() => {
		setValue("");
		setError(null);
	}, []);

	return {
		mode,
		value,
		setValue: (v: string) => {
			setValue(v);
			setError(null);
		},
		error,
		canUseCode,
		setUseCode,
		needsWindow,
		continueInWindow: openWindow,
		ready: mode === "key" ? !needsWindow : value.length > 0,
		auth: () =>
			mode === "password"
				? { password: value }
				: mode === "code"
					? { recoveryCode: value }
					: { webauthnKey: true },
		takeError,
		reset,
	};
}
