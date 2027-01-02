import type { BrowserContext } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	backgroundWorker,
	createVault,
	expectUnlocked,
	openPopup,
	stopBackgroundWorker,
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

const VIEW_CHECK = "vault:viewcheck";
const viewCheckAt = async (context: BrowserContext) => {
	const sw = await backgroundWorker(context);
	return sw.evaluate(async (name) => (await chrome.alarms.get(name))?.scheduledTime, VIEW_CHECK);
};

// The browser stops an idle worker under an open view, which then connects to the next one. A view
// closed in between is one nobody heard close.
test("Immediate locks when the last view closed while the worker was stopped", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await lockImmediately(context);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await setup.close();
	expect(await unlocked(context)).toBe(true);

	// Hold the popup in that gap: it finds no worker to connect to again.
	await popup.evaluate(() => {
		chrome.runtime.connect = () => {
			throw new Error("no worker");
		};
	});
	const site = await context.newPage();
	await stopBackgroundWorker(site);
	await popup.close();

	// A page asking about its fields is what starts the next one.
	await site.goto("https://example.com");
	await expect.poll(() => unlocked(context)).toBe(false);
});

test("Immediate locks after a close nobody heard over a finished setup tab", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await lockImmediately(context);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);

	// Neither page connects to another worker until the popup has closed.
	await popup.evaluate(() => {
		chrome.runtime.connect = () => {
			throw new Error("no worker");
		};
	});
	await setup.evaluate(() => {
		const w = window as unknown as { __letGo: () => void };
		const later = window.setTimeout.bind(window);
		const held: TimerHandler[] = [];
		window.setTimeout = ((run: TimerHandler) => held.push(run)) as typeof window.setTimeout;
		w.__letGo = () => {
			window.setTimeout = later as typeof window.setTimeout;
			for (const run of held) later(run, 0);
		};
	});
	await stopBackgroundWorker(popup);
	await popup.close();
	await setup.evaluate(() => (window as unknown as { __letGo: () => void }).__letGo());

	await expect.poll(() => unlocked(context)).toBe(false);
	await expect(setup.getByRole("heading", { name: /Vault ready/i })).toBeVisible();
});

test("Immediate keeps the vault open for a view the worker stopped under", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await lockImmediately(context);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await setup.close();
	const before = await viewCheckAt(context);
	expect(before).toBeGreaterThan(0);

	await stopBackgroundWorker(popup);
	// The new worker sets the alarm again once it has looked for views and found this one.
	await expect.poll(() => viewCheckAt(context)).toBeGreaterThan(before as number);
	expect(await unlocked(context)).toBe(true);
	await expectUnlocked(popup);
	await popup.close();
	await expect.poll(() => unlocked(context)).toBe(false);
});
