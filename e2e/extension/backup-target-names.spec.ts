import { expect, test } from "./fixtures";
import { backgroundWorker, createVault, expectUnlocked, gotoBackups, openPopup } from "./helpers";

// Issue #353: two WebDAV targets both read "Other WebDAV". A target can be given a name of the
// user's, and each card says where it backs up to.

const HOME = "https://nas.home.test/dav/";
const OFFICE = "https://files.office.test/dav/";

const davTarget = (id: string, serverUrl: string) => ({
	id,
	providerId: "webdav",
	provider: "webdav",
	serverUrl,
	frequency: "daily",
	keep: 30,
	creds: { iv: "AAAA", ciphertext: "BBBB" },
});

test("a backup target can be named, and each card shows its server", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);

	const sw = await backgroundWorker(context);
	const key = await sw.evaluate(async () => {
		const reg = (await chrome.storage.local.get("vault.registry"))["vault.registry"] as {
			vaults: { id: string }[];
		};
		return `backup.targets:${reg.vaults[0]?.id}`;
	});
	await sw.evaluate(
		async ([k, targets]) => {
			await chrome.storage.local.set({ [k as string]: targets });
		},
		[key, [davTarget("home", HOME), davTarget("office", OFFICE)]] as const,
	);

	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await gotoBackups(popup);
	await expect(popup.getByText("Other WebDAV", { exact: true })).toHaveCount(2);
	await expect(popup.getByText(HOME, { exact: true })).toBeVisible();
	await expect(popup.getByText(OFFICE, { exact: true })).toBeVisible();

	await popup.getByRole("button", { name: "Edit", exact: true }).first().click();
	await popup.getByLabel("Name (optional)").fill("Home NAS");
	await popup.getByRole("button", { name: "Save", exact: true }).click();

	await expect(popup.getByText("Home NAS", { exact: true })).toBeVisible();
	await expect(popup.getByText("Other WebDAV", { exact: true })).toHaveCount(1);
	await expect(popup.getByText(HOME, { exact: true })).toBeVisible();

	const stored = await sw.evaluate(
		async (k) => (await chrome.storage.local.get(k))[k] as { id: string; name?: string }[],
		key,
	);
	expect(stored.map((t) => [t.id, t.name])).toEqual([
		["home", "Home NAS"],
		["office", undefined],
	]);
});
