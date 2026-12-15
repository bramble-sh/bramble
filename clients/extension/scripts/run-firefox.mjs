// `pnpm run:firefox`: the built add-on in a Firefox profile kept between runs (and worktrees), so
// a vault made once is still there next time. `pnpm run:firefox:fresh` starts from an empty one.

import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cmd } from "web-ext";

const profile =
	process.env.BRAMBLE_FIREFOX_PROFILE ?? path.join(homedir(), ".cache", "bramble", "firefox-dev-profile");
mkdirSync(profile, { recursive: true });

// web-ext won't keep changes in Firefox's everyday profile, and checks by reading Firefox's
// profiles.ini, which macOS can refuse (EPERM) to a shell without access to Firefox's data. This
// profile is a directory of our own, never that one, so the check is skipped.
const webExt = path.dirname(createRequire(import.meta.url).resolve("web-ext"));
const firefoxApp = await import(pathToFileURL(path.join(webExt, "lib/firefox/index.js")).href);
const app = {
	...firefoxApp,
	useProfile: (dir, options) =>
		firefoxApp.useProfile(dir, { ...options, isFirefoxDefaultProfile: async () => false }),
};

console.log(`Firefox profile: ${profile}`);
await cmd.run(
	{
		sourceDir: fileURLToPath(new URL("../dist-firefox", import.meta.url)),
		firefoxProfile: profile,
		keepProfileChanges: true,
		// Keep the add-on's storage and its moz-extension:// address when the temporary add-on is
		// removed, which is where the vault lives.
		pref: {
			"extensions.webextensions.keepStorageOnUninstall": true,
			"extensions.webextensions.keepUuidOnUninstall": true,
		},
		args: process.argv.slice(2),
	},
	{ firefoxApp: app },
);
