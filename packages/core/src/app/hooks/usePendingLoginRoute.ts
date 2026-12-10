import { useEffect, useRef } from "react";

/** A credential the mobile autofill provider captured, to seed a prefilled add-login form. */
export interface PendingLogin {
	name: string;
	/** `https://<host>` or `androidapp://<package>`; empty when the caller isn't vouched for. */
	url: string;
	username: string;
	password: string;
}

/** The routes that hold a half-made entry, which a capture must not navigate away from. */
const ENTRY_FORM = /^\/vault\/(new\/[^/]+|totp-setup|[^/]+\/edit)\/?$/;

export const isEntryForm = (pathname: string): boolean => ENTRY_FORM.test(pathname);

/**
 * Open the add-login form for a captured sign-in, once the vault is open and no entry form is.
 * The host queues captures and hands over one at a time: `taken` tells it this one is in a form,
 * so it drops it and offers the next, which waits for that form to close rather than replace it.
 * A capture is compared by identity, so the same arrival never opens twice, and one the host has
 * dropped can't come back when the app remounts.
 */
export function usePendingLoginRoute(
	login: PendingLogin | undefined,
	open: boolean,
	formOpen: boolean,
	go: (login: PendingLogin) => void,
	taken?: (login: PendingLogin) => void,
): void {
	const delivered = useRef<PendingLogin | null>(null);
	// From a delivery until the router shows its form, so the next capture can't overtake it.
	const opening = useRef(false);
	useEffect(() => {
		if (formOpen || !open) opening.current = false;
		if (!login || !open || formOpen || opening.current || delivered.current === login) return;
		delivered.current = login;
		opening.current = true;
		go(login);
		taken?.(login);
	}, [login, open, formOpen, go, taken]);
}
