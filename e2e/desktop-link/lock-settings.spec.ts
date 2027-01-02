import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { desk, expect, test } from "./fixtures";

// The shell keeps the auto-lock's settings itself (autolock.rs, LockPrefs): Settings changes them,
// and another program rewriting meta.json on disk changes neither what locks the vault nor what
// Settings shows. The timeout is the open vault's own (the `severalVaults` flag, on in this build).
test.use({ ownApp: "lock-settings" });

const READ = `
	const { desktopStorage } = await import("/src/adapters/storage.ts");
	const vault = await desktopStorage.getMeta("active-vault");
	return {
		vault,
		device: await desktopStorage.getMeta("pref.autoLockMinutes"),
		minutes: await desktopStorage.getMeta("pref.autoLockMinutes:" + vault),
		screen: await desktopStorage.getMeta("pref.lockOnScreenLock"),
	};
`;

test("the lock's settings are the ones chosen in Settings, whatever meta.json says", async ({
	desktop,
}) => {
	const chosen = await desk<{ toggle: string | null }>(`
		await front();
		await click(/^Settings$/);
		await click(/^General$/);
		const toggle = await waitFor(() => find(/^Toggle lock when the screen locks$/));
		await fillLabel(/^Timeout$/, "60");
		await sleep(300);
		return { toggle: toggle.getAttribute("aria-pressed") };
	`);
	// On by default, as in Chromium.
	expect(chosen.toggle).toBe("true");
	const { vault, ...read } = await desk<{ vault: string }>(READ);
	expect(read).toEqual({ device: 15, minutes: 60, screen: true });
	const own = `pref.autoLockMinutes:${vault}`;

	const meta = path.join(desktop.home, "Library/Application Support/app.bramble.desktop/meta.json");
	const onDisk = JSON.parse(readFileSync(meta, "utf8")) as Record<string, unknown>;
	expect(onDisk[own]).toBe(60);
	writeFileSync(
		meta,
		JSON.stringify({
			...onDisk,
			"pref.autoLockMinutes": 0,
			[own]: 0,
			"pref.lockOnScreenLock": false,
		}),
	);

	expect(await desk(READ)).toEqual({ vault, ...read });
	const shown = await desk<{ timeout: string; toggle: string | null }>(`
		await click(/^Security$/);
		await click(/^General$/);
		const toggle = await waitFor(() => find(/^Toggle lock when the screen locks$/));
		const label = await waitFor(() => find(/^Timeout$/, "label"));
		return { timeout: (label.control || label.querySelector("select")).value, toggle: toggle.getAttribute("aria-pressed") };
	`);
	expect(shown).toEqual({ timeout: "60", toggle: "true" });

	// Turning it off in Settings is what turns it off.
	const off = await desk<{ toggle: string | null }>(`
		await click(/^Toggle lock when the screen locks$/);
		await sleep(300);
		return { toggle: find(/^Toggle lock when the screen locks$/).getAttribute("aria-pressed") };
	`);
	expect(off.toggle).toBe("false");
	expect(await desk(READ)).toEqual({ vault, ...read, screen: false });
});
