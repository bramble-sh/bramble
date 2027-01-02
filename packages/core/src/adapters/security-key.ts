/**
 * A security key's PIN typed into Bramble itself, for a platform that talks to the key directly
 * and so has no OS or browser dialog to ask for it: the desktop app on macOS and Linux, and the
 * Android app. The PIN goes with the request; this adapter only says what the key needs next and
 * whether one is plugged in. Absent everywhere else. See docs/security-keys-desktop-firefox.md and
 * docs/security-keys-mobile.md.
 */

/** What the key needs from the user right now. */
export interface SecurityKeyStatus {
	/** "touch-again": a second touch while a key is added, which most keys want for its secret.
	 * "hold": a phone's "insert", where the key can also be held to it over NFC. "hold-still": the
	 * phone lost the key mid-request and waits for it again. "hold-again": an NFC tap is one touch,
	 * which adding the key spent, so its secret needs another tap. */
	state:
		| "insert"
		| "hold"
		| "hold-still"
		| "hold-again"
		| "touch"
		| "touch-again"
		| "choose"
		| "done";
}

export interface SecurityKeyPinAdapter {
	/** Follow the request in flight; returns an unsubscribe. */
	onStatus(cb: (status: SecurityKeyStatus) => void): () => void;
	/** Whether a security key is plugged in, so the unlock screen can ask for its PIN first. */
	keyPresent(): Promise<boolean>;
	cancel(): Promise<void>;
	/** The PIN may be left empty: a key with a fingerprint reader takes the finger instead, and one
	 * that needs its PIN refuses with "required". */
	pinOptional?: boolean;
}

/** Why a key request came back, for the screen to say in place. */
export type SecurityKeyTrouble =
	| "wrong"
	| "blocked"
	| "auth-blocked"
	| "not-set"
	| "required"
	| "policy"
	/** Linux without the FIDO udev rules: the key is there, but this user may not open it. */
	| "no-access"
	/** An earlier request still holds the key. */
	| "busy"
	/** The key already unlocks this vault: the same key would only be added twice. */
	| "already-added"
	/** Windows saved the new key to a phone or to this PC instead of a security key. */
	| "not-security-key"
	/** Something other than a security key answered, where only one of those will do. */
	| "not-portable";

export class SecurityKeyError extends Error {
	constructor(
		readonly trouble: SecurityKeyTrouble,
		message: string,
		/** PIN tries left before the key blocks it, when the key says. */
		readonly attemptsLeft?: number,
	) {
		super(message);
		this.name = "SecurityKeyError";
	}
}
