import { rmSync } from "node:fs";
import type { Page } from "@playwright/test";
import { launchPeerBrowser, olderExtension } from "../extension/fixtures";
import { optionsUrl, popupUrl, unlock } from "../extension/helpers";
import {
	APPROVE,
	APPROVE_QUESTION,
	addLogin,
	enterCode,
	expect,
	expectPaired,
	fullCode,
	gotoSync,
	openAdvanced,
	type Peer,
	PW,
	pairWithPhone,
	syncSettled,
	test,
	timeEdit,
} from "./fixtures";

// The report of 2026-12-01 (docs/p2p-sync-revocation-hardening.md, "A device the roster doesn't
// hold"): a browser locked while the phone added another browser, and the phone went away before it
// could pass the newcomer on. The newcomer knows the first browser; the first browser doesn't know
// it, and used to turn it away in silence.

/**
 * The report's devices: `first` pairs with the phone and locks, the phone adds `second`, the phone
 * goes away, and `first` unlocks. Returns the first browser's vault list, unlocked.
 */
async function newcomerWhileAway(
	first: Peer & { extensionId: string },
	second: Peer,
	mobile: Peer,
): Promise<Page> {
	const list = await pairWithPhone(first, mobile);
	await syncSettled(mobile.page);

	await test.step("the first browser locks, which stops its sync", async () => {
		await list.getByRole("button", { name: "Lock vault", exact: true }).click();
	});

	await test.step("the phone adds a second browser", async () => {
		await gotoSync(mobile.page);
		await mobile.page.getByRole("button", { name: /^Add a device$/i }).click();
		await mobile.page.locator('input[type="password"]').first().fill(PW);
		await mobile.page.getByRole("button", { name: "Continue", exact: true }).click();
		const code = await fullCode(mobile.page);
		await second.page.getByRole("button", { name: /Join a device/i }).click();
		await enterCode(second.page, code);
		await expect(mobile.page.getByText(APPROVE_QUESTION)).toBeVisible({ timeout: 90_000 });
		await mobile.page.getByRole("button", { name: APPROVE }).click();
		await expect(second.page.getByRole("heading", { name: "Vault unlocked" })).toBeVisible({
			timeout: 90_000,
		});
		await syncSettled(mobile.page);
	});

	await test.step("the phone goes away, and the first browser unlocks", async () => {
		await mobile.page.goto("about:blank");
		await unlock(list, PW);
	});
	return list;
}

/** The first browser's Sync settings, in a page of their own. */
async function syncSettings(first: Peer & { extensionId: string }): Promise<Page> {
	const sync = await first.context.newPage();
	await sync.goto(popupUrl(first.extensionId));
	const heading = sync.getByRole("heading", { name: /^(Devices|Device sync)$/i });
	if (!(await heading.isVisible().catch(() => false))) await gotoSync(sync);
	return sync;
}

/** A device's key as the app shows it, in fours. */
const DEVICE_ID = /^\S{4} \S{4} \S{4} \S{4}$/;

/** The newcomer, waiting on the first browser's Sync settings, with what the row shows. */
async function waitsThere(sync: Page): Promise<void> {
	// Nothing it says of itself: "A device", and its key in fours, with no date.
	await expect(sync.getByText("A device wants to sync", { exact: true })).toBeVisible({
		timeout: 90_000,
	});
	await expect(sync.getByText("Let it in if it's yours.")).toBeVisible();
	await expect(sync.getByText(DEVICE_ID)).toHaveCount(1);
	// The members' rows, with their dates and no keys.
	await expect(sync.getByText(/^Added /)).toHaveCount(2);
	await expectPaired(sync, 2);
}

/** The two browsers sync both ways once it is in. */
async function syncsWith(first: Page, second: Peer & { extensionId: string }): Promise<void> {
	const page = await second.context.newPage();
	await page.goto(popupUrl(second.extensionId));
	await expect(page.getByRole("button", { name: /Add New/i })).toBeVisible();
	// The closed hearing is followed by a new connection at the next announce, within 30 s, once
	// the newcomer has given up on this silent browser and the hearing has stopped reading it.
	await addLogin(page, "Added by the newcomer");
	await expect(first.getByText("Added by the newcomer")).toBeVisible({ timeout: 120_000 });
	await timeEdit(first, page, "first to newcomer");
}

test("a device added while this one was away waits here, and syncs once let in", async ({
	ext,
	ext2,
	mobile,
}) => {
	// Three devices, two pairings and a reconnect: past the suite's three minutes.
	test.setTimeout(420_000);
	const first = await newcomerWhileAway(ext, ext2, mobile);

	await test.step("the card under the vault list names it, and opens Settings to review it", async () => {
		await expect(first.getByText(/is waiting to sync with this device/)).toBeVisible({
			timeout: 90_000,
		});
		await expect(first.getByRole("button", { name: "Let in", exact: true })).toHaveCount(0);
		await first.getByRole("button", { name: "Review", exact: true }).click();
		await waitsThere(first);
	});

	await test.step("by the ID the newcomer shows under Advanced", async () => {
		const own = await syncSettings(ext2);
		await openAdvanced(own);
		const id = await own.getByText(DEVICE_ID).textContent();
		await expect(first.getByText(DEVICE_ID)).toHaveText(id ?? "");
		// A popup reopens where the last one was: back to the list, for the steps after.
		await own.getByRole("button", { name: "Go to vault" }).click();
		await expect(own.getByRole("button", { name: /Add New/i })).toBeVisible();
		await own.close();
	});

	await test.step("Settings lets it in", async () => {
		await first.getByRole("button", { name: /^Let .+ in$/ }).click();
		await expect(first.getByText(/wants to sync$/)).toHaveCount(0);
		await expectPaired(first, 3, 30_000);
	});

	await test.step("and the two browsers sync", async () => {
		await first.getByRole("button", { name: "Go to vault" }).click();
		await syncsWith(first, ext2);
	});
});

test("on a device with no key yet, Let in asks for the master password first", async ({
	ext,
	ext2,
	mobile,
}) => {
	test.setTimeout(420_000);
	const first = await newcomerWhileAway(ext, ext2, mobile);
	const sync = await syncSettings(ext);

	await test.step("the first browser has no key, as after an update", async () => {
		// The unlock derives it; take it away again, as a device updated and unlocked without the
		// master password would have none.
		await expect.poll(() => sync.evaluate(admissionKeys), { timeout: 30_000 }).toHaveLength(1);
		await sync.evaluate(async () => {
			const all = await chrome.storage.local.get(null);
			await chrome.storage.local.remove(
				Object.keys(all).filter((k) => k.startsWith("sync.admission:")),
			);
		});
		await expect(
			sync.getByText("Enter your master password to finish securing sync"),
		).toBeVisible();
	});

	await test.step("Let in asks for the master password, then lets it in", async () => {
		await waitsThere(sync);
		await sync.getByRole("button", { name: /^Let .+ in$/ }).click();
		await sync.getByLabel("Master password").fill(PW);
		await sync.getByRole("button", { name: "Continue", exact: true }).click();
		await expect(sync.getByText(/wants to sync$/)).toHaveCount(0);
		await expectPaired(sync, 3, 30_000);
		await expect(sync.getByText("Enter your master password to finish securing sync")).toHaveCount(
			0,
		);
	});

	await test.step("and the two browsers sync", async () => {
		await syncsWith(first, ext2);
	});
});

test("a released build added while this one was away is heard out, and let in", async ({
	ext,
	mobile,
}) => {
	// One with admission, so the record it introduces itself with lets it in: one before it has none.
	const old = olderExtension({ atLeast: "1.45.0" });
	test.skip(!old.path, old.why);
	test.setTimeout(420_000);
	// A released build sends its whole vault ahead of its roster, and knows nothing of being heard.
	const older = await launchPeerBrowser(undefined, old.path ?? undefined);
	try {
		const page = await older.context.newPage();
		await page.goto(optionsUrl(older.extensionId));
		await page.locator("#root").waitFor();
		const second = { context: older.context, page, extensionId: older.extensionId };
		const first = await newcomerWhileAway(ext, second, mobile);
		const sync = await syncSettings(ext);
		await waitsThere(sync);
		await sync.getByRole("button", { name: /^Let .+ in$/ }).click();
		await expectPaired(sync, 3, 30_000);
		await syncsWith(first, second);
	} finally {
		await older.context.close();
		rmSync(older.profileDir, { recursive: true, force: true });
	}
});

test("a released build that was away hears out a device this build added, and lets it in", async ({
	ext2,
	mobile,
}) => {
	// The newcomer's id is this build's: one a released build refused to hear out was never shown.
	const old = olderExtension({ atLeast: "1.45.0" });
	test.skip(!old.path, old.why);
	test.setTimeout(420_000);
	const older = await launchPeerBrowser(undefined, old.path ?? undefined);
	try {
		const page = await older.context.newPage();
		await page.goto(optionsUrl(older.extensionId));
		await page.locator("#root").waitFor();
		const away = { context: older.context, page, extensionId: older.extensionId };
		const first = await newcomerWhileAway(away, ext2, mobile);
		// Its Settings words the rows differ from this build's (no "Options for" before the redesign):
		// the button is the same, and the roster it stores says who is in.
		const sync = await syncSettings(away);
		await sync.getByRole("button", { name: /^Let .+ in$/ }).click({ timeout: 90_000 });
		await expect(sync.getByText(/^Synced( |$)/)).toBeVisible({ timeout: 30_000 });
		await expect.poll(() => sync.evaluate(rosterSize), { timeout: 30_000 }).toBe(3);
		await syncsWith(first, ext2);
	} finally {
		await older.context.close();
		rmSync(older.profileDir, { recursive: true, force: true });
	}
});

/** How many devices the stored group's roster holds, read from an extension page. */
async function rosterSize(): Promise<number> {
	const all = await chrome.storage.local.get(null);
	const key = Object.keys(all).find((k) => k.startsWith("sync.group"));
	const group = key ? (all[key] as { roster?: { devices?: unknown[] } }) : undefined;
	return group?.roster?.devices?.length ?? 0;
}

/** The keys of the stored admission states, read from an extension page. */
async function admissionKeys(): Promise<string[]> {
	const all = await chrome.storage.local.get(null);
	return Object.keys(all).filter((k) => k.startsWith("sync.admission:"));
}
