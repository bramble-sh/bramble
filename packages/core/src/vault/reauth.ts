/**
 * Proof that whoever is at the device owns the vault, asked again before something an unlocked
 * vault left alone must not allow. A vault with a master password takes only that; one without
 * takes a tap of one of its keys, or its emergency code for when the keys are gone.
 */
export type VaultReauth = { password: string } | { webauthnKey: true } | { recoveryCode: string };

/** The master password, key tap or emergency code asked for again didn't check out. */
export class ReauthFailedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ReauthFailedError";
	}
}
