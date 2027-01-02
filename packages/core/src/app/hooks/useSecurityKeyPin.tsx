import { i18n } from "@lingui/core";
import { msg, plural } from "@lingui/core/macro";
import { useEffect, useRef, useState } from "react";
import {
	SecurityKeyError,
	type SecurityKeyPinAdapter,
	type SecurityKeyStatus,
} from "../../adapters/security-key";

// The desktop asks for a security key's PIN in its own field rather than a dialog (macOS, Linux).
// These are the pieces the unlock screen and Settings share. See
// docs/security-keys-desktop-firefox.md, section 6.

/** How often the unlock screen looks for a key being plugged in. */
const PRESENCE_POLL_MS = 1000;

/**
 * Whether the unlock screen asks for the key's PIN instead of the master password. It opens in
 * PIN mode when a key is plugged in, and switches there when one is plugged in while the password
 * field is still empty. Only a key arriving moves it: someone who chose the master password with
 * the key already in stays there.
 */
export function useKeyPinMode(
	adapter: SecurityKeyPinAdapter | undefined,
	opts: { enabled: boolean; passwordEmpty: () => boolean },
): { keyMode: boolean; setKeyMode: (on: boolean) => void; keyPresent: boolean } {
	const [keyMode, setKeyMode] = useState(false);
	const [keyPresent, setKeyPresent] = useState(false);
	const wasPresent = useRef<boolean | null>(null);
	const passwordEmpty = useRef(opts.passwordEmpty);
	passwordEmpty.current = opts.passwordEmpty;
	const active = Boolean(adapter) && opts.enabled;

	useEffect(() => {
		if (!adapter || !active) return;
		let stopped = false;
		const look = async () => {
			const present = await adapter.keyPresent().catch(() => false);
			if (stopped) return;
			setKeyPresent(present);
			const arrived = present && wasPresent.current !== true;
			wasPresent.current = present;
			if (arrived && passwordEmpty.current()) setKeyMode(true);
		};
		void look();
		const timer = setInterval(() => {
			if (document.visibilityState === "visible") void look();
		}, PRESENCE_POLL_MS);
		return () => {
			stopped = true;
			clearInterval(timer);
		};
	}, [adapter, active]);

	return { keyMode: active && keyMode, setKeyMode, keyPresent };
}

/** What the key needs right now, while a request runs; null once it is done. Subscribed for as
 * long as the screen shows, so a status sent the moment a request starts is not missed. */
export function useKeyStatus(
	adapter: SecurityKeyPinAdapter | undefined,
): SecurityKeyStatus["state"] | null {
	const [state, setState] = useState<SecurityKeyStatus["state"] | null>(null);
	useEffect(() => {
		if (!adapter) return;
		return adapter.onStatus((s) => setState(s.state === "done" ? null : s.state));
	}, [adapter]);
	return state;
}

/** An error from a key request, in words for the field it came from: the desktop's own, since
 * core's browser copy talks about taps and browsers. Plain i18n calls rather than the React macro:
 * this runs in catch blocks, where the macro's `t` is not reliably compiled. */
export function securityKeyErrorText(e: unknown, during: "add" | "unlock"): string {
	// A cancel, a timeout, a key pulled out, or (on unlock) a key that was never added here.
	if ((e as { cause?: { name?: string } })?.cause?.name === "NotAllowedError") {
		return during === "add"
			? i18n._(msg`Your key didn't answer in time. Try again.`)
			: i18n._(msg`None of your keys answered. Try again, or use your master password.`);
	}
	if (!(e instanceof SecurityKeyError)) return e instanceof Error ? e.message : String(e);
	switch (e.trouble) {
		case "wrong":
			return e.attemptsLeft === undefined
				? i18n._(msg`Wrong PIN.`)
				: plural(e.attemptsLeft, {
						one: "Wrong PIN. # try left.",
						other: "Wrong PIN. # tries left.",
					});
		case "blocked":
			return i18n._(msg`This key's PIN is blocked. Reset the key to use it again.`);
		case "auth-blocked":
			return i18n._(msg`Take your key away or unplug it, then try again.`);
		case "not-set":
			return i18n._(msg`This key has no PIN yet.`);
		case "required":
			return i18n._(msg`Enter your security key's PIN.`);
		case "policy":
			return i18n._(msg`Your key doesn't accept that PIN. Try a longer one.`);
		case "no-access":
			return i18n._(
				msg`Bramble can't open your security key. See Security keys on Linux in the help.`,
			);
		case "busy":
			return i18n._(msg`Your key is still busy. Try again in a moment.`);
		case "already-added":
			return i18n._(msg`This key is already added.`);
		case "not-security-key":
			return i18n._(
				msg`Bramble Desktop only adds security keys. Try again and choose Security key.`,
			);
		case "not-portable":
			return i18n._(msg`Only a security key works here. Try again with one.`);
	}
}
