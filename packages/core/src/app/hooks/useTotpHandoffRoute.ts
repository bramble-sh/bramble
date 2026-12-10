import { useCallback, useEffect, useRef, useState } from "react";
import { setPendingTotp } from "../pending-totp";

/**
 * One arrival of an `otpauth://` key from the OS. A new object per arrival, even for the same
 * link: opening a setup link twice is two arrivals, while the shell holding on to the last one
 * across a lock is not.
 */
export interface TotpHandoff {
	uri: string;
}

/**
 * A shell's handed-over key, held while App can't route it (locked, or not mounted while another
 * view is up) and dropped once it has: App remounts after Import or Create vault, and a key still
 * held would reopen the setup screen it was already shown on. `subscribe` is the shell's
 * `onTotpHandoff`.
 */
export function useHeldTotpHandoff(
	subscribe: (cb: (uri: string) => void) => () => void,
): [TotpHandoff | undefined, (handoff: TotpHandoff) => void] {
	const [held, setHeld] = useState<TotpHandoff>();
	useEffect(() => subscribe((uri) => setHeld({ uri })), [subscribe]);
	const taken = useCallback(
		(handoff: TotpHandoff) => setHeld((cur) => (cur === handoff ? undefined : cur)),
		[],
	);
	return [held, taken];
}

/**
 * Park a handed-over key and open the setup screen, once the vault is open, then tell the shell
 * it was taken. Deferred past unlock because being launched from another app while locked is the
 * normal case. See docs/totp-uri-handler.md.
 */
export function useTotpHandoffRoute(
	handoff: TotpHandoff | undefined,
	open: boolean,
	go: () => void,
	taken?: (handoff: TotpHandoff) => void,
): void {
	const routed = useRef<TotpHandoff | null>(null);
	useEffect(() => {
		if (!handoff || !open || routed.current === handoff) return;
		routed.current = handoff;
		setPendingTotp(handoff.uri);
		go();
		taken?.(handoff);
	}, [handoff, open, go, taken]);
}
