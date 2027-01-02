import { useLingui } from "@lingui/react/macro";
import { useCallback, useMemo } from "react";
import { usePlatform } from "../context/PlatformContext";
import { UserFacingError } from "../util/user-facing-error";
import type { LockWait } from "../vault/write-lock";

/** What a save fails with while another writer holds the vault. */
export function useNotSaved(): () => Error {
	const { t } = useLingui();
	return useCallback(
		() =>
			new UserFacingError(
				t`Not saved. Bramble is still writing another change to this vault. Try again in a moment.`,
			),
		[t],
	);
}

/** For what the user saves, never for what syncing or an unlock writes on its own: those wait. */
export function useSaveWait(): LockWait | undefined {
	const { shell } = usePlatform();
	const refused = useNotSaved();
	return useMemo(
		() => (shell.saveWaitMs === undefined ? undefined : { ms: shell.saveWaitMs, refused }),
		[shell, refused],
	);
}
