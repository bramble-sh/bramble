import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	createVault,
	entryRow,
	holdBreachChecks,
	openExampleLogin,
	openPopup,
	POPUP_SIZE,
	toVaultList,
	unlock,
} from "./helpers";
import { setTextSize } from "./text-size-walk";

const SAVE = "ControlOrMeta+s";
const LOCK = "ControlOrMeta+l";

async function startLogin(popup: Page, name: string) {
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill(name);
}

/** A shortcut's keys in the bottom corner: "Ctrl+L", or "⌘L" on a Mac. */
const keys = (popup: Page, letter: "L" | "S") =>
	popup.locator("footer kbd").filter({ hasText: new RegExp(`${letter}$`) });

async function expectLocked(popup: Page) {
	await expect(popup.getByLabel("Master password", { exact: true })).toBeVisible();
}

test("Ctrl/Cmd+S saves an entry being created, then the same one being edited", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);

	await startLogin(popup, "Example Login");
	await popup.keyboard.press(SAVE);
	await entryRow(popup, "Example Login").click();

	await popup.getByRole("button", { name: "Edit entry" }).click();
	await popup.getByLabel("Username or email", { exact: true }).fill("alice@example.com");
	await popup.keyboard.press(SAVE);
	// Back on the entry, showing what was typed.
	await expect(popup.getByRole("button", { name: "Edit entry" })).toBeVisible();
	await expect(popup.getByText("alice@example.com")).toBeVisible();
});

test("Ctrl/Cmd+L locks the vault from any of its screens", async ({ context, extensionId }) => {
	// An open entry, whose screen has no Lock button.
	const popup = await openExampleLogin(context, extensionId);
	await popup.keyboard.press(LOCK);
	await expectLocked(popup);

	// The list.
	await unlock(popup);
	await toVaultList(popup);
	await popup.keyboard.press(LOCK);
	await expectLocked(popup);

	await unlock(popup);
	await popup.getByRole("button", { name: "Settings", exact: true }).click();
	await expect(popup.getByRole("heading", { name: "Settings" })).toBeVisible();
	await popup.keyboard.press(LOCK);
	await expectLocked(popup);

	// A form being filled in, whose changes go with it.
	await unlock(popup);
	await toVaultList(popup);
	await startLogin(popup, "Unsaved Login");
	await popup.keyboard.press(LOCK);
	await expectLocked(popup);
	await unlock(popup);
	await toVaultList(popup);
	await expect(entryRow(popup, "Example Login")).toBeVisible();
	await expect(entryRow(popup, "Unsaved Login")).toHaveCount(0);
});

test("locking straight after saving keeps the entry", async ({ context, extensionId }) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);

	await startLogin(popup, "Example Login");
	await popup.keyboard.press(SAVE);
	await popup.keyboard.press(LOCK);
	await expectLocked(popup);

	await unlock(popup);
	await toVaultList(popup);
	await expect(entryRow(popup, "Example Login")).toBeVisible();
});

test("the Lock button lets a slow save finish first", async ({ context, extensionId }) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId, { detached: true });
	const answer = await holdBreachChecks(popup);
	// Two panes, where the header and its Lock button stay up beside the form.
	await popup.setViewportSize({ width: 1000, height: 700 });

	await startLogin(popup, "Example Login");
	await popup.getByLabel("Password", { exact: true }).fill("s3cr3t-pw-01");
	await popup.getByRole("button", { name: "Save Login" }).click();
	await popup.getByRole("button", { name: "Lock vault", exact: true }).click();
	answer();
	await expectLocked(popup);

	await unlock(popup);
	await expect(entryRow(popup, "Example Login")).toBeVisible();
});

test("the bottom corner shows the keys, but not at the cost of a second line", async ({
	context,
	extensionId,
}) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await popup.setViewportSize(POPUP_SIZE);
	await expect(keys(popup, "L")).toBeInViewport({ ratio: 0.9 });

	await setTextSize(popup, 2.5);
	await expect(keys(popup, "L")).not.toBeInViewport();
	const lines = await popup
		.locator("footer")
		.evaluate((bar) => bar.clientHeight / Number.parseFloat(getComputedStyle(bar).lineHeight));
	expect(lines).toBeLessThan(2);
	await setTextSize(popup, 1);

	await startLogin(popup, "Example Login");
	await expect(keys(popup, "S")).toBeInViewport({ ratio: 0.9 });
	await expect(keys(popup, "L")).toBeInViewport({ ratio: 0.9 });
});

test("in two panes, the bars under them make one line", async ({ context, extensionId }) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId, { detached: true });
	await popup.setViewportSize({ width: 1000, height: 700 });
	const bars = popup.locator("footer");
	await expect(bars).toHaveCount(2);
	for (const size of [1, 1.5]) {
		await setTextSize(popup, size);
		const [list, open] = await bars.evaluateAll((all) =>
			all.map((bar) => bar.getBoundingClientRect().top),
		);
		expect(open, `at ${size * 100}%`).toBeCloseTo(list!, 1);
	}
});
