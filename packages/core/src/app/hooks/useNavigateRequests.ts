import { useEffect, useRef, useState } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { useVault, useVaultActions } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { leaveVault } from "../entry-save";

/**
 * Go where the host asks while this window is already open, e.g. the desktop panel opening a
 * highlighted entry. `go` is the router's, so the route's own guards still run and a request made
 * while locked lands on the unlock screen. One in another vault shows that vault first.
 */
export function useNavigateRequests(go: (href: string) => void): void {
	const { shell } = usePlatform();
	const { opening } = useVault();
	const { switchVault } = useVaultActions();
	const { activeId, vaults } = useVaultRegistry();
	const [waiting, setWaiting] = useState<{ href: string; vaultId: string } | null>(null);
	const latest = useRef({ activeId, vaults, switchVault, go });
	latest.current = { activeId, vaults, switchVault, go };

	useEffect(
		() =>
			shell.onNavigateRequest?.((href, vaultId) => {
				const now = latest.current;
				setWaiting(null);
				if (!vaultId || vaultId === now.activeId) return now.go(href);
				if (!now.vaults.some((v) => v.id === vaultId)) return;
				void leaveVault(() => now.switchVault(vaultId))
					.then((left) => left && setWaiting({ href, vaultId }))
					.catch((e) => console.error("[vault] couldn't switch to the entry's vault:", e));
			}),
		[shell],
	);

	// Not before that vault is the one shown: the guards would hold the route for the one left.
	useEffect(() => {
		if (!waiting || opening || waiting.vaultId !== activeId) return;
		setWaiting(null);
		latest.current.go(waiting.href);
	}, [waiting, opening, activeId]);
}
