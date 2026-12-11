import { useEffect } from "react";
import { usePlatform } from "../../context/PlatformContext";

/** Tell the host once a setup flow (create, join, restore, import) shows its finished screen. */
export function useSetupFinished(finished: boolean): void {
	const { shell } = usePlatform();
	useEffect(() => {
		if (finished) shell.setupFinished?.();
	}, [finished, shell]);
}
