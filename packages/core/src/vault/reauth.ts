/** Proof that whoever is at the device owns the vault: the master password, or a security-key tap. */
export type VaultReauth = { password: string } | { webauthnKey: true };

/** The master password (or, on a vault without one, the key tap) asked for again didn't check out. */
export class ReauthFailedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ReauthFailedError";
	}
}
