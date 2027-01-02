import type { BrowserContext, Page } from "@playwright/test";
import { TEXT_SIZE_STEPS } from "../../packages/core/src/app/display";
import { expect, test } from "./fixtures";
import {
	autoLock,
	createVault,
	entryRow,
	expectUnlocked,
	framesPass,
	lock,
	openPopup,
	optionsUrl,
	POPUP_SIZE,
	STRONG_PW,
	unlock,
} from "./helpers";
import { setTextSize } from "./text-size-walk";

// #200. Rows are asserted by name, not pixels: a restored offset that is right in pixels still
// shows the wrong rows when the virtualizer's row estimate is off.

const ENTRY_COUNT = 150;
/** Deep enough that a few px of estimate error per row moves the list by whole rows. */
const SCROLL_DEPTH = 6400;

/** `longNames`: every third entry's name runs to several lines at a large text size. */
function bitwardenExport(longNames = false): string {
	const items = Array.from({ length: ENTRY_COUNT }, (_, i) => ({
		type: 1,
		name: `Entry ${String(i).padStart(3, "0")}${longNames && i % 3 === 0 ? " for an account whose name runs on and on" : ""}`,
		notes: `Notes for entry ${i}`,
		login: {
			username: `user${i}@example.com`,
			password: `pw-${i}-Zx9mQ2vLp7wK4tR8`,
			uris: [{ uri: `https://site${i}.example.com` }],
		},
	}));
	return JSON.stringify({ encrypted: false, items });
}

async function popupWithLongList(
	context: BrowserContext,
	extensionId: string,
	longNames = false,
): Promise<Page> {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await setup.goto(`${optionsUrl(extensionId)}?screen=import`);
	await setup.locator("#root").waitFor();
	const gate = setup.getByLabel(/Master password/i);
	if (await gate.isVisible().catch(() => false)) {
		await gate.fill(STRONG_PW);
		await setup.getByRole("button", { name: /^Unlock$/i }).click();
	}
	const card = setup
		.locator("label")
		.filter({ hasText: /Bitwarden/ })
		.first();
	await expect(card).toBeVisible();
	await card.locator('input[type="file"]').setInputFiles({
		name: "bitwarden-export.json",
		mimeType: "application/json",
		buffer: Buffer.from(bitwardenExport(longNames), "utf8"),
	});
	await setup.getByRole("button", { name: new RegExp(`Import ${ENTRY_COUNT} items`) }).click();
	await expect(setup.getByText(`Imported ${ENTRY_COUNT} items`)).toBeVisible({ timeout: 60_000 });

	const popup = await context.newPage();
	await popup.setViewportSize({ width: 500, height: 800 });
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await expect(popup.locator("[data-entry-row]").first()).toBeVisible();
	return popup;
}

/** The list's scroller: its own box, or the whole screen at a large text size. */
const list = (page: Page) => page.locator('[data-scroll-restoration-id="vault-list"]');

/** Names of the rows on screen, top first. */
const visibleRows = (page: Page): Promise<string[]> =>
	list(page).evaluate((el) => {
		const box = el.getBoundingClientRect();
		return [...el.querySelectorAll("[data-row-open]")]
			.filter((row) => {
				const r = row.getBoundingClientRect();
				return r.top >= box.top && r.bottom <= box.bottom;
			})
			.map((row) => row.querySelector("h4")?.textContent ?? "");
	});

const topRow = async (page: Page) => (await visibleRows(page))[0];

/** Resolves once the list has held still for two frames: a wheel scrolls smoothly over several,
 *  and the virtualizer moves rows as it measures the ones coming into view. */
const settledList = (page: Page): Promise<void> =>
	list(page).evaluate(
		(el) =>
			new Promise<void>((resolve) => {
				const snap = () =>
					`${el.scrollTop}:${el.querySelector("[data-row-open]")?.getBoundingClientRect().top}`;
				let last = snap();
				let still = 0;
				const tick = () =>
					requestAnimationFrame(() => {
						const now = snap();
						still = now === last ? still + 1 : 0;
						last = now;
						if (still >= 2) resolve();
						else tick();
					});
				tick();
			}),
	);

/** Scroll the list to its very end. Rows measured on the way in can leave it taller than it was
 *  when the scroll landed, so scroll again until the end holds once the list is still. */
async function scrollToEnd(page: Page): Promise<void> {
	await expect
		.poll(async () => {
			await list(page).evaluate((el) => el.scrollTo(0, el.scrollHeight));
			await settledList(page);
			return list(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
		})
		.toBeLessThanOrEqual(1);
}

/** Wheel down like a user, a step at a time, until the list is `depth` deep. Each step lands
 *  before the next, so the virtualizer measures every row on the way. */
async function wheelTo(page: Page, depth: number): Promise<void> {
	await list(page).hover();
	while ((await list(page).evaluate((el) => el.scrollTop)) < depth) {
		await page.mouse.wheel(0, 300);
		await settledList(page);
	}
}

/** Wheel down like a user, so the virtualizer measures every row on the way. */
async function scrollDeep(page: Page): Promise<string[]> {
	await wheelTo(page, SCROLL_DEPTH);
	const rows = await visibleRows(page);
	// The tests open the second row and expect the first back on top: three in view is enough, and
	// at double text size the popup fits only three.
	expect(rows.length).toBeGreaterThan(2);
	expect(rows[0]).not.toBe("Entry 000");
	return rows;
}

async function openRecord(page: Page, name: string) {
	await entryRow(page, name).click();
	await expect(page.getByRole("button", { name: "Go back" })).toBeVisible();
}

async function openNewLoginForm(page: Page) {
	await page.getByRole("button", { name: /Add New/i }).click();
	await page.getByRole("button", { name: /Add a new login/i }).click();
	await expect(page.getByLabel("Name", { exact: true })).toBeVisible();
}

test("the back button returns to the row the list was on", async ({ context, extensionId }) => {
	test.setTimeout(120_000);
	const popup = await popupWithLongList(context, extensionId);
	const rows = await scrollDeep(popup);

	await openRecord(popup, rows[2]!);
	await popup.getByRole("button", { name: "Go back" }).click();

	await expect.poll(() => topRow(popup)).toBe(rows[0]);
});

test("at a large text size, where rows differ in height, back returns to the same row", async ({
	context,
	extensionId,
}) => {
	test.setTimeout(120_000);
	const popup = await popupWithLongList(context, extensionId, true);
	await setTextSize(popup, 2);
	const rows = await scrollDeep(popup);

	await openRecord(popup, rows[1]!);
	await popup.getByRole("button", { name: "Go back" }).click();

	await expect.poll(() => topRow(popup)).toBe(rows[0]);
});

test("the status bar stays in view as text grows, until it would crowd out the rows", async ({
	context,
	extensionId,
}) => {
	test.setTimeout(180_000);
	const popup = await popupWithLongList(context, extensionId);
	const bar = popup.locator("footer").filter({ hasText: `${ENTRY_COUNT} items` });
	const scrollTo = (at: "top" | "half") =>
		list(popup).evaluate((el, at) => el.scrollTo(0, at === "top" ? 0 : el.scrollHeight / 2), at);
	// The popup, a pop-out the size of an iPad held sideways (the list is the left of two panes),
	// and one the size of the smallest iPhone.
	for (const [where, size] of [
		["popup", POPUP_SIZE],
		["iPad-sized pop-out", { width: 1194, height: 834 }],
		["phone-sized pop-out", { width: 375, height: 667 }],
	] as const) {
		if (where !== "popup") await openPopup(popup, extensionId, { detached: true });
		await popup.setViewportSize(size);
		for (const step of TEXT_SIZE_STEPS) {
			await setTextSize(popup, step);
			const at = `${where} at ${Math.round(step * 100)}%`;
			if (step <= 1.5) {
				await scrollTo("top");
				await expect(bar, at).toBeInViewport({ ratio: 1 });
				await scrollTo("half");
				await expect(bar, `${at}, scrolled halfway`).toBeInViewport({ ratio: 1 });
			}
			await scrollToEnd(popup);
			// All but a sliver: scrollHeight rounds a height in fractions of a pixel, so the end of
			// the list can sit a fifth of a pixel short of it.
			await expect(bar, `${at}, scrolled to the end`).toBeInViewport({ ratio: 0.9 });
		}
	}
	// At the largest size on a phone, the search and the bar would leave no room for a whole row.
	await scrollTo("top");
	await expect(bar).not.toBeInViewport();

	// A row the pinned bar hides comes up clear of it when it takes focus, as Tab gives it.
	await setTextSize(popup, 1.5);
	await settledList(popup);
	const focused = await list(popup).evaluate((main) => {
		const barTop = main.querySelector("footer")?.getBoundingClientRect().top ?? 0;
		const row = [...main.querySelectorAll<HTMLElement>("[data-row-open]")].find(
			(r) => r.getBoundingClientRect().bottom > barTop,
		);
		row?.focus();
		return row !== undefined;
	});
	expect(focused).toBe(true);
	await expect
		.poll(() =>
			list(popup).evaluate((main) => {
				const barTop = main.querySelector("footer")?.getBoundingClientRect().top ?? 0;
				return (document.activeElement?.getBoundingClientRect().bottom ?? 0) - barTop;
			}),
		)
		.toBeLessThanOrEqual(1);
	await setTextSize(popup, 1);
});

test("deleting a record returns to the row the list was on", async ({ context, extensionId }) => {
	test.setTimeout(120_000);
	const popup = await popupWithLongList(context, extensionId);
	const rows = await scrollDeep(popup);

	await openRecord(popup, rows[2]!);
	await popup
		.getByRole("button", { name: /^Delete/ })
		.first()
		.click();
	await popup
		.getByRole("button", { name: /^Delete/ })
		.last()
		.click();

	await expect.poll(() => topRow(popup)).toBe(rows[0]);
	expect(await visibleRows(popup)).not.toContain(rows[2]);
});

test("cancelling a new item returns to the row the list was on", async ({
	context,
	extensionId,
}) => {
	test.setTimeout(120_000);
	const popup = await popupWithLongList(context, extensionId);
	const rows = await scrollDeep(popup);

	await openNewLoginForm(popup);
	await popup.getByRole("button", { name: "Cancel" }).click();

	await expect.poll(() => topRow(popup)).toBe(rows[0]);
});

test("a position still restores after a sort change with no scroll since", async ({
	context,
	extensionId,
}) => {
	test.setTimeout(120_000);
	const popup = await popupWithLongList(context, extensionId);
	const before = await scrollDeep(popup);

	await popup.getByLabel("Sort").selectOption("name-desc");
	await expect.poll(() => topRow(popup)).not.toBe(before[0]);
	await settledList(popup);
	const rows = await visibleRows(popup);

	await openRecord(popup, rows[2]!);
	await popup.getByRole("button", { name: "Go back" }).click();

	await expect.poll(() => topRow(popup)).toBe(rows[0]);
});

test("a new item opens once saved, and going back returns to the same place in the list", async ({
	context,
	extensionId,
}) => {
	test.setTimeout(120_000);
	const popup = await popupWithLongList(context, extensionId);
	await scrollDeep(popup);
	const top = await topRow(popup);

	await openNewLoginForm(popup);
	await popup.getByLabel("Name", { exact: true }).fill("Zz Brand New");
	await popup.getByLabel("Password", { exact: true }).fill("s3cr3t-pw-01");
	await popup.getByRole("button", { name: /Save Login/i }).click();

	await expect(popup.getByRole("heading", { name: "Zz Brand New", exact: true })).toBeVisible();
	await expect(popup.getByRole("button", { name: "Edit entry" })).toBeVisible();
	await popup.getByRole("button", { name: "Go back" }).click();

	await expect.poll(() => topRow(popup)).toBe(top);
});

test("the Generator opened after a scrolled Settings starts at the top", async ({
	context,
	extensionId,
}) => {
	test.setTimeout(120_000);
	const popup = await popupWithLongList(context, extensionId);
	await popup.setViewportSize({ width: 500, height: 300 });
	// Settings and the Generator scroll in an element at the same place in the page, so a router
	// restoring every screen's offset carries the one into the other.
	await popup.getByRole("button", { name: "Settings", exact: true }).click();
	await expect(popup.getByRole("navigation", { name: "Settings sections" })).toBeVisible();
	const screen = () => popup.getByRole("main").locator("..");
	await screen().hover();
	await popup.mouse.wheel(0, 400);
	await expect.poll(() => screen().evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

	await popup.getByRole("button", { name: "Generator", exact: true }).click();
	await expect(popup.getByRole("button", { name: "Passphrase", exact: true })).toBeVisible();
	// The router restores in the step that renders the screen, so a frame on, it has, were it going
	// to.
	await framesPass(popup);
	expect(await screen().evaluate((el) => el.scrollTop)).toBe(0);
});

// A lock means starting over: the unlock opens the list at the top, whatever was on screen. Only
// leaving the mobile app returns to where it was (e2e/sync/unlock-after-leaving.spec.ts).
test("unlocking after the Lock button opens the list at the top", async ({
	context,
	extensionId,
}) => {
	test.setTimeout(120_000);
	const popup = await popupWithLongList(context, extensionId);
	await scrollDeep(popup);

	await lock(popup);
	await unlock(popup);

	await expect.poll(() => topRow(popup)).toBe("Entry 000");
	// A restore would land as the list renders: a frame on, it is still at the top.
	await framesPass(popup);
	expect(await topRow(popup)).toBe("Entry 000");
});

test("an auto-lock opens the list at the top, without the search", async ({
	context,
	extensionId,
}) => {
	test.setTimeout(120_000);
	const popup = await popupWithLongList(context, extensionId);
	const search = popup.getByLabel(/Search vault/i);
	await search.fill("Entry 1");
	await expect(entryRow(popup, "Entry 000")).toHaveCount(0);
	await wheelTo(popup, 1200);

	await autoLock(context, popup);
	await unlock(popup);

	await expect(search).toHaveValue("");
	await expect.poll(() => topRow(popup)).toBe("Entry 000");
});

test("an auto-lock opens the list, not the Settings tab", async ({ context, extensionId }) => {
	test.setTimeout(120_000);
	const popup = await popupWithLongList(context, extensionId);
	await popup.getByRole("button", { name: "Settings", exact: true }).click();
	const tabs = popup.getByRole("navigation", { name: "Settings sections" });
	await tabs.getByRole("button", { name: "Sync" }).click();

	await autoLock(context, popup);
	await unlock(popup);

	await expect(tabs).toHaveCount(0);
	await expect(list(popup)).toBeVisible();
});

test("unlocking after the Lock button opens the list", async ({ context, extensionId }) => {
	test.setTimeout(120_000);
	const popup = await popupWithLongList(context, extensionId);
	await popup.getByRole("button", { name: "Settings", exact: true }).click();
	await expect(popup.getByRole("navigation", { name: "Settings sections" })).toBeVisible();

	await lock(popup);
	await unlock(popup);

	await expect(popup.getByRole("navigation", { name: "Settings sections" })).toHaveCount(0);
	await expect(list(popup)).toBeVisible();
});

// The order lives in the list's address, which a reopened popup or the home button starts
// without; the remembered one fills in.
test("the sort order sticks after reopening and going home", async ({ context, extensionId }) => {
	test.setTimeout(120_000);
	const popup = await popupWithLongList(context, extensionId);
	await popup.getByLabel("Sort").selectOption("name-desc");
	await expect.poll(() => topRow(popup)).toBe("Entry 149");

	await popup.getByRole("button", { name: "Settings", exact: true }).click();
	await popup.getByRole("button", { name: "Go to vault" }).click();
	await expect.poll(() => topRow(popup)).toBe("Entry 149");

	await popup.close();
	const reopened = await context.newPage();
	await reopened.setViewportSize({ width: 500, height: 800 });
	await openPopup(reopened, extensionId);
	await expectUnlocked(reopened);
	await expect(reopened.getByLabel("Sort")).toHaveValue("name-desc");
	await expect.poll(() => topRow(reopened)).toBe("Entry 149");
});
