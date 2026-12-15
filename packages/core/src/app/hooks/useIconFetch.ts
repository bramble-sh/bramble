import { useEffect, useRef, useState } from "react";
import { fetchTransport } from "../../adapters/http";
import { useCan, usePlatform } from "../../context/PlatformContext";
import { encodeIcon } from "../../entry-icons/encode";
import { fetchSiteIcon } from "../../entry-icons/fetch";
import { onIconQueue, runIconFetches } from "../../entry-icons/fetch-queue";
import { useSyncedSettings } from "../../hooks/synced-settings";
import { useFlag } from "../../hooks/useFlag";
import { usePrefs } from "../../hooks/usePrefs";
import { useVault } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";

interface Session {
	cancelled: boolean;
	running: boolean;
	/** Something was queued or changed during a run, so another pass follows it. */
	again: boolean;
}

/**
 * While icon fetching is on, fetches the icons this device's saves are waiting for
 * (entry-icons/fetch-queue): on unlock, after a save here, and when the vault changes, which is
 * how a save from a page in the extension's background shows up. See docs/entry-icons.md.
 */
export function useIconFetch(): void {
	const { entries, setEntriesIcon } = useVault();
	const { storage, http } = usePlatform();
	const { activeId } = useVaultRegistry();
	const { prefs, loaded } = usePrefs();
	// Unlocked AND the open vault loaded, so a save can't land in the vault being switched away from.
	const { ready: vaultOpen } = useSyncedSettings();
	const iconsOn = useFlag("entryIcons");
	const can = useCan("iconFetch") && iconsOn;
	// A new key starts a session; locking, switching vaults or turning fetching off ends one.
	const sessionKey = can && loaded && prefs.iconFetchEnabled && vaultOpen ? (activeId ?? "") : null;

	const latest = useRef({ entries, save: setEntriesIcon });
	latest.current = { entries, save: setEntriesIcon };
	const [queued, setQueued] = useState(0);
	useEffect(() => onIconQueue(() => setQueued((n) => n + 1)), []);

	const session = useRef<Session | null>(null);
	useEffect(() => {
		if (sessionKey === null) return;
		const s: Session = { cancelled: false, running: false, again: false };
		session.current = s;
		return () => {
			s.cancelled = true;
		};
	}, [sessionKey]);

	// `entries` and `queued` are what call for a pass; the pass itself reads the latest of each.
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above
	useEffect(() => {
		const s = session.current;
		if (sessionKey === null || !s || s.cancelled) return;
		if (s.running) {
			s.again = true;
			return;
		}
		s.running = true;
		void (async () => {
			do {
				s.again = false;
				await runIconFetches(storage, s, {
					entries: () => latest.current.entries,
					fetch: (site) =>
						fetchSiteIcon(site, { http: http ?? fetchTransport, encode: encodeIcon }),
					save: (results) => latest.current.save(results),
				}).catch(() => {});
			} while (s.again && !s.cancelled);
			s.running = false;
		})();
	}, [sessionKey, entries, queued, storage, http]);
}
