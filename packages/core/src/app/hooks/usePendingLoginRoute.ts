import { useEffect, useRef } from "react";

/** A credential the mobile autofill provider captured, to seed a prefilled add-login form. */
export interface PendingLogin {
	name: string;
	/** `https://<host>` or `android://<cert hash>@<package>`; empty when the caller isn't vouched for. */
	url: string;
	/** The `https://<host>` that vouches for the app in `url`, if one does. */
	website?: string;
	username: string;
	password: string;
}

/** The routes that hold a half-made entry, which a capture must not navigate away from. */
const ENTRY_FORM = /^\/vault\/(new\/[^/]+|totp-setup|[^/]+\/edit)\/?$/;

export const isEntryForm = (pathname: string): boolean => ENTRY_FORM.test(pathname);

/** What `usePendingLoginRoute` asks of its host. */
export interface PendingLoginHost {
	/** Fill the add-login form with `login` for when it next opens, and open it. */
	go: (login: PendingLogin) => void;
	/** Fill the add-login form with `login` for when it next opens, without opening it. */
	prefill: (login: PendingLogin) => void;
	/** `login` is in a form: drop it from what is offered, and offer the next. */
	taken?: (login: PendingLogin) => void;
	/** The person closed `login`'s form, saved or not: it is finished with. */
	done?: (login: PendingLogin) => void;
}

/**
 * Open the add-login form for a captured sign-in, once the vault is open and no entry form is.
 * The host queues captures and hands over one at a time: `taken` tells it this one is in a form,
 * so it drops it and offers the next, which waits for that form to close rather than replace it.
 * A capture is compared by identity, so the same arrival never opens twice, and one the host has
 * dropped can't come back when the app remounts.
 *
 * A capture stays this hook's until the person closes its form with the vault open (`done`). A
 * lock takes the form away (the router leaves it for the unlock screen), so the form is filled
 * again for when the unlock returns to it, and opened again if the unlock goes elsewhere.
 */
export function usePendingLoginRoute(
	login: PendingLogin | undefined,
	open: boolean,
	formOpen: boolean,
	host: PendingLoginHost,
): void {
	const { go, prefill, taken, done } = host;
	const delivered = useRef<PendingLogin | null>(null);
	// From a delivery until the router shows its form, so the next capture can't overtake it.
	const opening = useRef(false);
	// The capture in a form, or on its way to one, and whether the person has had its form yet.
	const held = useRef<{ login: PendingLogin; shown: boolean } | null>(null);
	useEffect(() => {
		if (formOpen || !open) opening.current = false;
		const mine = held.current;
		if (mine) {
			if (!open) {
				if (mine.shown) prefill(mine.login);
				mine.shown = false;
			} else if (formOpen) {
				mine.shown = true;
			} else if (mine.shown) {
				held.current = null;
				done?.(mine.login);
			} else if (!opening.current) {
				opening.current = true;
				go(mine.login);
			}
		}
		if (!login || !open || formOpen || opening.current || delivered.current === login) return;
		delivered.current = login;
		opening.current = true;
		held.current = { login, shown: false };
		go(login);
		taken?.(login);
	}, [login, open, formOpen, go, prefill, taken, done]);
}
