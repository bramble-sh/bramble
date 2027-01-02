/// <reference types="chrome" />

import { IDENTITY_AUTOFILL_SEEN } from "../browser-saving";
import { api } from "../platform-api";
import { broadcastToTabs } from "./autofill-index";
import { on } from "./router";

// Extension storage holds the vault files and every setting, and is for the extension's own pages.
// A page's content script needs three of its values, for what it draws there: it asks for them
// (content/page-settings.ts), and hears of each change. See docs/storage.md.

/** content/text-scale.ts's and content/theme-colors.ts's keys, spelled out: importing them would
 * split the content script's flat bundle. */
export const PAGE_SETTING_KEYS = [IDENTITY_AUTOFILL_SEEN, "display.textSize", "display.colors"];

/** Chrome and Edge 140, Safari 27.2. Before those, and in Firefox, a content script could still
 * read it, and none does. */
async function keepStorageToOwnPages(): Promise<void> {
	try {
		await api.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
	} catch {}
}
void keepStorageToOwnPages();

const pageSettings = () => api.storage.local.get(PAGE_SETTING_KEYS);

// Not extensionOnly: the content script is the caller, and none of the three is vault data.
on("PAGE_SETTINGS", async () => ({ ok: true, data: await pageSettings() }));

api.storage.onChanged.addListener((changes, area) => {
	if (area !== "local" || !PAGE_SETTING_KEYS.some((key) => key in changes)) return;
	void pageSettings()
		.then((settings) => broadcastToTabs("PAGE_SETTINGS", settings))
		.catch(() => {});
});
