import type { BrowserContext } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	backgroundWorker,
	createVault,
	expectUnlocked,
	openPopup,
	waitOutViewCloseDebounce,
} from "./helpers";

async function lockImmediately(context: BrowserContext) {
	const sw = await backgroundWorker(context);
	await sw.evaluate(() => chrome.storage.local.set({ "pref.autoLockMinutes": -1 }));
}

const unlocked = async (context: BrowserContext) => {
	const sw = await backgroundWorker(context);
	return sw.evaluate(async () =>
		Object.keys(await chrome.storage.session.get(null)).some((k) => k.startsWith("vault.vek:")),
	);
};

// The tab that set the vault up stays open on "Vault ready" until someone closes it, and it used
// to count as Bramble being in use, so closing the popup never locked.
test("Immediate locks when the popup closes over a finished setup tab", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await lockImmediately(context);

	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await popup.close();
	await expect.poll(() => unlocked(context)).toBe(false);
	await expect(setup.getByRole("heading", { name: /Vault ready/i })).toBeVisible();
});

test("Immediate keeps the vault open while a setup tab is in use", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await lockImmediately(context);
	await setup.goto(`chrome-extension://${extensionId}/options.html?screen=import`);
	await expect(setup.getByRole("heading", { name: /Import/i }).first()).toBeVisible();
	// Views the background hears close from here on, through a listener on the same port as its
	// own: both run in the one event.
	const sw = await backgroundWorker(context);
	await sw.evaluate(() => {
		const g = globalThis as unknown as { __viewsClosed: number };
		g.__viewsClosed = 0;
		chrome.runtime.onConnect.addListener((port) => {
			if (port.name === "tp-view") port.onDisconnect.addListener(() => g.__viewsClosed++);
		});
	});

	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await popup.close();
	await expect
		.poll(() =>
			sw.evaluate(() => (globalThis as unknown as { __viewsClosed: number }).__viewsClosed),
		)
		.toBe(1);
	// A lock that close called for would follow it by the close's debounce.
	await waitOutViewCloseDebounce(setup);
	expect(await unlocked(context)).toBe(true);
	await setup.close();
	await expect.poll(() => unlocked(context)).toBe(false);
});
