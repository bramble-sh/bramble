import { registerPlugin } from "@capacitor/core";
import type { InstalledApp } from "@core/adapters/shell";

/** LinkedAppsPlugin.kt. `get` answers with nothing for an app that isn't installed. */
const Native = registerPlugin<{
	get(opts: { package: string }): Promise<{ name?: string; icon?: string }>;
	open(opts: { package: string }): Promise<void>;
}>("LinkedApps");

/** The app a login is linked to, by the phone's own name and icon for it. */
export async function installedApp(packageName: string): Promise<InstalledApp | null> {
	try {
		const { name, icon } = await Native.get({ package: packageName });
		return name && icon ? { name, icon: `data:image/png;base64,${icon}` } : null;
	} catch {
		// The web preview has no plugin.
		return null;
	}
}

export async function openApp(packageName: string): Promise<void> {
	await Native.open({ package: packageName });
}
