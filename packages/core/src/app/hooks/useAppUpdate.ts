import { useEffect, useRef } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { usePrefs } from "../../hooks/usePrefs";
import {
	type AvailableUpdate,
	fetchLatest,
	installedVersion,
	isCheckDue,
	pendingUpdate,
	UPDATE_MANIFEST_URL,
} from "../app-update";

export interface AppUpdateNotice extends AvailableUpdate {
	onDismiss(): void;
}

/** Outside the hook because the vault list remounts on every visit, and an app that stays in memory
 * for weeks still has to check each day. */
let checking = false;
let failedAt: number | undefined;

/** Test-only. */
export function resetAppUpdateSession(): void {
	checking = false;
	failedAt = undefined;
}

/**
 * The mobile update notice: checks for updates at most once a day while `updateCheck` is on, and
 * returns the newer version until it is taken or dismissed. Null everywhere else, including the
 * desktop, which has its own updater, and an install another app keeps current.
 */
export function useAppUpdate(): AppUpdateNotice | null {
	const { target, shell } = usePlatform();
	const { prefs, loaded, update } = usePrefs();
	const current = installedVersion(shell.version);
	const enabled =
		loaded &&
		prefs.updateCheck &&
		!!UPDATE_MANIFEST_URL[target] &&
		!!current &&
		!shell.updatesManagedExternally?.();

	// Read at completion, not at start: a dismissal while the request is out must survive it.
	const state = useRef(prefs.appUpdate);
	state.current = prefs.appUpdate;

	useEffect(() => {
		if (!enabled || checking || !isCheckDue(state.current, Date.now(), failedAt)) return;
		checking = true;
		void fetchLatest(target)
			.then(
				(latest) => update("appUpdate", { ...state.current, checkedAt: Date.now(), latest }),
				() => {
					failedAt = Date.now();
				},
			)
			.finally(() => {
				checking = false;
			});
	}, [enabled, target, update]);

	const found = enabled && current ? pendingUpdate(prefs.appUpdate, current) : null;
	if (!found) return null;
	return {
		...found,
		onDismiss: () => void update("appUpdate", { ...state.current, dismissed: found.version }),
	};
}
