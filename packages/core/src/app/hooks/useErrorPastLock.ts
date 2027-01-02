import { useCallback } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { useCryptoErrorMessage } from "../../hooks/useCryptoErrorMessage";
import { useToast } from "../components/ui/toast";

/**
 * Keeps on screen why something failed when the failure also locked the vault: the lock screen has
 * taken the place of the form that would have said so. False when it's still open.
 */
export function useErrorPastLock(): (error: unknown) => Promise<boolean> {
	const { crypto } = usePlatform();
	const { show } = useToast();
	const message = useCryptoErrorMessage();
	return useCallback(
		async (error) => {
			if (!(await crypto.isLocked().catch(() => false))) return false;
			show({ message: message(error), variant: "error", durationMs: 0 });
			return true;
		},
		[crypto, show, message],
	);
}
