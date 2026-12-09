import { useEffect, useState } from "react";
import { useCan, usePlatform } from "../../context/PlatformContext";

/**
 * Whether this device may add attachments: the `addFiles` capability, or, where that is off
 * (Firefox), a link to the desktop app, which is then the only way a file leaves this device.
 * `needsLink` is true once it is known that linking the desktop app is what adding waits on, so
 * a linked device never flashes the way to the link while its status is read.
 */
export function useAddFiles(): { canAdd: boolean; needsLink: boolean } {
	const always = useCan("addFiles");
	const { desktopLink } = usePlatform();
	const [linked, setLinked] = useState<boolean | undefined>(undefined);
	useEffect(() => {
		if (always || !desktopLink) return;
		let live = true;
		desktopLink
			.status()
			.then((s) => {
				if (live) setLinked(s.paired && s.permitted !== false);
			})
			.catch(() => {
				// Unreadable is not linked: the way to the link is where to see why.
				if (live) setLinked(false);
			});
		return () => {
			live = false;
		};
	}, [always, desktopLink]);
	return { canAdd: always || linked === true, needsLink: !always && linked === false };
}

/** Whether this device may add attachments; see `useAddFiles`. */
export function useCanAddFiles(): boolean {
	return useAddFiles().canAdd;
}
