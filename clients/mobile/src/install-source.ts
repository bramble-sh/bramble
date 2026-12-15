import { registerPlugin } from "@capacitor/core";
import { mobileTarget } from "./adapters/target";

// Apps that keep an Android install current themselves: F-Droid and its clients, and Obtainium,
// which follows the GitHub releases. See docs/mobile-update-notice.md.
const UPDATERS = new Set([
	"org.fdroid.fdroid",
	"org.fdroid.basic",
	"org.fdroid.fdroid.privileged",
	"com.looker.droidify",
	"com.machiav3lli.fdroid",
	"dev.imranr.obtainium",
	"dev.imranr.obtainium.fdroid",
]);

const Native = registerPlugin<{ get(): Promise<{ installer?: string }> }>("InstallSource");

let byUpdater = false;

/** Asks Android once, before the first render, which app installed Bramble. */
export async function resolveInstallSource(): Promise<void> {
	if (mobileTarget !== "android") return;
	try {
		const { installer } = await Native.get();
		byUpdater = !!installer && UPDATERS.has(installer);
	} catch {
		// The web preview has no plugin.
	}
}

/** True when another app keeps this install current. */
export function installedByUpdater(): boolean {
	return byUpdater;
}
