import { DESKTOP_ENTRY, DESKTOP_PW, desk, expect, test } from "./fixtures";
import {
	desktopAddLogin,
	desktopAddVaultBeside,
	desktopOpenVault,
	desktopOpenVaults,
	desktopSwitchTo,
} from "./steps";

// Several vaults open at once (#356, docs/multiple-vaults.md): changing vault asks for nothing
// while the other is open, the quick-access panel searches them all, each closes by its own clock,
// and Lock closes every one.
test.use({ ownApp: "several-open" });

const FIRST = "Vault 1";
const SECOND = "Family";
const SECOND_ENTRY = "Digital library";
/** In both logins' names. */
const BOTH = "git";

interface Match {
	vaultId: string;
	id: string;
	name: string;
}

interface Results {
	matches: Match[];
	vaults?: { id: string; name: string }[];
}

const search = (query: string) =>
	desk<Results>(
		`return await window.__TAURI_INTERNALS__.invoke("spotlight_search", { query: ${JSON.stringify(query)}, limit: 10 });`,
	);

/** These two vaults open and no other, the second with its login, whichever of these tests ran
 * before. The first is on screen. */
async function bothOpen(): Promise<void> {
	const known = await desk<boolean>(`
		const { desktopStorage } = await import("/src/adapters/storage.ts");
		const { vaults } = await desktopStorage.getMeta("vault.registry");
		return vaults.some((v) => v.label === ${JSON.stringify(SECOND)});
	`);
	if (await desk<boolean>("return !!find(/^Unlock Vault$/);")) await unlock();
	if (known) await desktopOpenVault(FIRST);
	else {
		await desktopAddVaultBeside(SECOND);
		await desktopAddLogin(SECOND_ENTRY);
	}
	if ((await desktopSwitchTo(SECOND)).includes("Master password")) await unlock();
	await desktopSwitchTo(FIRST);
	expect(await desktopOpenVaults()).toEqual([SECOND, FIRST]);
}

const unlock = () =>
	desk(`
		await front();
		await waitFor(() => find(/^Unlock Vault$/));
		await fillPasswords(${JSON.stringify(DESKTOP_PW)});
		await click(/^Unlock Vault$/);
		await waitFor(() => find(/^Add New$/));
	`);

/** autolock.rs, CHECK_SECONDS: how often the app looks at the clocks. */
const CHECK_MS = 2_000;

/** Let one vault's clock run this many checks ahead of the next one's. */
const letClocksPart = (checks: number) => new Promise((r) => setTimeout(r, checks * CHECK_MS));

test("a second vault opens beside the first, and both are searched and shown", async ({
	desktop,
}) => {
	void desktop;
	await bothOpen();

	const first = await desktopSwitchTo(FIRST);
	expect(first).toContain(DESKTOP_ENTRY);
	expect(first).not.toContain(SECOND_ENTRY);
	const second = await desktopSwitchTo(SECOND);
	expect(second).toContain(SECOND_ENTRY);
	expect(second).not.toContain(DESKTOP_ENTRY);

	// The panel: both match alike, so the vault on screen leads.
	const { matches, vaults } = await search(BOTH);
	expect(matches.map((m) => m.name)).toEqual([SECOND_ENTRY, DESKTOP_ENTRY]);
	expect(vaults?.map((v) => v.name)).toEqual([SECOND, FIRST]);
	expect(matches.map((m) => m.vaultId)).toEqual(vaults?.map((v) => v.id));

	// Opening the one in the vault behind shows that vault, then the entry.
	const behind = matches.find((m) => m.name === DESKTOP_ENTRY);
	const shown = await desk<{ vault: string; text: string }>(`
		await window.__TAURI_INTERNALS__.invoke("spotlight_open_entry", ${JSON.stringify({ vaultId: behind?.vaultId, id: behind?.id })});
		await waitFor(() => text().includes("octocat@example.com") && find(/^Edit/));
		return { vault: names(document.querySelector("[data-testid=active-vault-label]"))[2], text: text() };
	`);
	expect(shown.vault).toBe(FIRST);
	expect(shown.text).toContain(DESKTOP_ENTRY);
	expect(await desktopOpenVaults()).toEqual([SECOND, FIRST]);
});

test("Lock closes every vault, and one password opens one of them", async ({ desktop }) => {
	void desktop;
	await bothOpen();
	await desk("await click(/^Lock (vault|all vaults)$/);");
	await expect.poll(desktopOpenVaults).toEqual([]);
	expect((await search(BOTH)).matches).toEqual([]);

	await unlock();
	expect(await desktopOpenVaults()).toEqual([FIRST]);
	const { matches, vaults } = await search(BOTH);
	expect(matches.map((m) => m.name)).toEqual([DESKTOP_ENTRY]);
	expect(vaults).toBeUndefined();
});

test("a vault closes by its own clock, and the one on screen stays", async ({ desktop }) => {
	void desktop;
	await bothOpen();
	await desktopOpenVault(FIRST);
	// The shortest timeout the app takes: Settings offers five minutes and up.
	await desk(`
		const { desktopStorage } = await import("/src/adapters/storage.ts");
		await desktopStorage.setMeta("pref.autoLockMinutes", 1);
	`);
	expect(await desktopOpenVaults()).toEqual([FIRST]);
	await letClocksPart(5);

	expect(await desktopSwitchTo(SECOND)).toContain("Master password");
	await unlock();
	expect(await desktopOpenVaults()).toEqual([SECOND, FIRST]);

	// The first sat unused longest, so it goes first and alone.
	await expect.poll(desktopOpenVaults, { timeout: 75_000 }).toEqual([SECOND]);
	await desk(`
		const { desktopStorage } = await import("/src/adapters/storage.ts");
		await desktopStorage.setMeta("pref.autoLockMinutes", 15);
	`);
	expect((await search(BOTH)).matches.map((m) => m.name)).toEqual([SECOND_ENTRY]);
	expect(await desk<string>("return text();")).toContain(SECOND_ENTRY);

	// Going back to it asks for its password; the other is still open behind.
	expect(await desktopSwitchTo(FIRST)).toContain("Master password");
	expect(await desktopOpenVaults()).toEqual([SECOND]);
});

// What ships: the severalVaults flag is off, and only a development build like this one has it on.
test("with the flag off, one vault is open at a time", async ({ desktop }) => {
	void desktop;
	await bothOpen();
	await desk("await click(/^Lock (vault|all vaults)$/);");
	await setSeveralVaults(false);
	try {
		await unlock();
		expect(await desktopOpenVaults()).toEqual([FIRST]);

		// A switch locks the vault it leaves, both ways.
		expect(await desktopSwitchTo(SECOND)).toContain("Master password");
		expect(await desktopOpenVaults()).toEqual([]);
		await unlock();
		expect(await desktopOpenVaults()).toEqual([SECOND]);
		expect((await search(BOTH)).matches.map((m) => m.name)).toEqual([SECOND_ENTRY]);
		expect(await desktopSwitchTo(FIRST)).toContain("Master password");
		await unlock();

		// So does making another one beside it.
		await desktopAddVaultBeside("Third");
		await expect.poll(desktopOpenVaults).toEqual(["Third"]);
		expect((await search(BOTH)).matches).toEqual([]);
	} finally {
		await setSeveralVaults(true);
	}
});

/** Tick or clear the flag in the dev flags panel (Cmd+Shift+Alt+F). */
async function setSeveralVaults(on: boolean): Promise<void> {
	await desk(`
		await front();
		window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyF", metaKey: true, shiftKey: true, altKey: true }));
		const box = (await waitFor(() => find(/^severalVaults/))).control;
		if (box.checked !== ${on}) box.click();
		await waitFor(() => box.checked === ${on});
		await click(/^Close$/);
	`);
}
