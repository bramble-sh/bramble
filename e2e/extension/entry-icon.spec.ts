import type { Page } from "@playwright/test";
import { axeViolations } from "./a11y";
import { expect, test } from "./fixtures";
import {
	entryRow,
	expectUnlocked,
	lock,
	openExampleLogin,
	openPopup,
	POPUP_SIZE,
	rowTile,
	seedExampleLogin,
	unlock,
} from "./helpers";

// Picking an entry's icon yourself (docs/entry-icons.md, "Picking an icon yourself"), through the
// real extension: the pick is saved on the entry, survives a lock, and shows in the list.

const SVG =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#0a7"/></svg>';

const LOGO = { name: "logo.svg", mimeType: "image/svg+xml", buffer: Buffer.from(SVG) };

/** Edit the open entry, set its icon in the picker with `choose`, and save. */
async function setIcon(
	popup: Page,
	choose: (dialog: ReturnType<Page["getByRole"]>) => Promise<void>,
) {
	await popup.getByRole("button", { name: "Edit entry" }).click();
	await popup.getByRole("button", { name: "Change icon" }).click();
	const dialog = popup.getByRole("dialog");
	await choose(dialog);
	await dialog.getByRole("button", { name: "Set" }).click();
	await expect(dialog).toBeHidden();
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await expect(popup.getByRole("button", { name: "Edit entry" })).toBeVisible();
}

async function toList(popup: Page) {
	await popup.getByRole("button", { name: "Back" }).first().click();
	await expect(entryRow(popup, "Example Login")).toBeVisible();
}

test("picks a built-in icon in the popup, which sends uploads to the window", async ({
	context,
	extensionId,
}) => {
	const popup = await openExampleLogin(context, extensionId);
	await popup.setViewportSize(POPUP_SIZE);
	await setIcon(popup, async (dialog) => {
		// The attached popup closes under a file picker.
		await expect(dialog.getByRole("button", { name: "Popout to window to upload" })).toBeVisible();
		expect(await axeViolations(popup)).toEqual([]);
		await dialog.getByRole("button", { name: "Built-in" }).click();
		// The whole pack in the popup's height: the grid scrolls, the buttons stay in sight.
		await expect(dialog.getByRole("button", { name: "Set" })).toBeInViewport({ ratio: 1 });
		await expect(dialog.getByRole("button", { name: "Cancel" })).toBeInViewport({ ratio: 1 });
		expect(await axeViolations(popup)).toEqual([]);
		// Dark mode too: the search field's label is muted text on the field, on the dialog's card.
		await popup.emulateMedia({ colorScheme: "dark" });
		await expect(popup.locator("html.dark")).toHaveCount(1);
		// Text colours ease over; axe would read them halfway.
		await popup.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)));
		expect(await axeViolations(popup)).toEqual([]);
		await popup.emulateMedia({ colorScheme: "light" });

		// The icons are one Tab stop, and Down moves a whole row of the grid.
		const radios = dialog.getByRole("radio");
		await dialog.getByLabel("Search icons").focus();
		await popup.keyboard.press("Tab");
		await expect(radios.first()).toBeFocused();
		await popup.keyboard.press("ArrowDown");
		const perRow = await radios.evaluateAll(
			(all) => all.filter((r) => r.offsetTop === (all[0] as HTMLElement).offsetTop).length,
		);
		expect(perRow).toBeGreaterThan(1);
		await expect(radios.nth(perRow)).toBeFocused();
		await expect(radios.nth(perRow)).toHaveAttribute("aria-checked", "true");
		await popup.keyboard.press("Tab");
		await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();

		await dialog.getByLabel("Search icons").fill("github");
		await dialog.getByRole("radio", { name: "github.com", exact: true }).click();
		await expect(dialog.getByText("github.com", { exact: true })).toBeVisible();
	});
	await toList(popup);
	expect(await rowTile(popup)).toBe("pack");
});

test("uploads an image, keeps it through a lock, and goes back to automatic", async ({
	context,
	extensionId,
}) => {
	const popup = await openExampleLogin(context, extensionId, { detached: true });
	await setIcon(popup, async (dialog) => {
		expect(await axeViolations(popup)).toEqual([]);
		// An SVG with no size of its own: it is drawn, and only the pixels are kept.
		await dialog.getByLabel("Drop an image here, or choose one").setInputFiles(LOGO);
		// Shown, and said aloud: the focus is still on the box.
		await expect(dialog.getByText("Your image", { exact: true }).first()).toBeVisible();
		await expect(dialog.getByRole("status")).toHaveText("Your image");
	});
	await toList(popup);
	expect(await rowTile(popup)).toBe("image data:image/webp;base64");

	await lock(popup);
	await unlock(popup);
	await expect(entryRow(popup, "Example Login")).toBeVisible();
	expect(await rowTile(popup)).toBe("image data:image/webp;base64");

	await popup.getByText("Example Login").click();
	await setIcon(popup, async (dialog) => {
		await dialog.getByRole("button", { name: "Remove image" }).click();
		await expect(dialog.getByText("No image", { exact: true }).first()).toBeVisible();
		// The button went with the image, so the focus moved on to Set.
		await expect(dialog.getByRole("button", { name: "Set" })).toBeFocused();
	});
	await toList(popup);
	expect(await rowTile(popup)).toBe("letter");
});

test("takes an image dropped on the box", async ({ context, extensionId }) => {
	const popup = await openExampleLogin(context, extensionId, { detached: true });
	await setIcon(popup, async (dialog) => {
		const files = await popup.evaluateHandle((svg) => {
			const data = new DataTransfer();
			data.items.add(new File([svg], "logo.svg", { type: "image/svg+xml" }));
			return data;
		}, SVG);
		const box = dialog.locator("label", { hasText: "Drop an image here, or choose one" });
		await box.dispatchEvent("dragover", { dataTransfer: files });
		await box.dispatchEvent("drop", { dataTransfer: files });
		await expect(dialog.getByText("Your image", { exact: true }).first()).toBeVisible();
	});
	await toList(popup);
	expect(await rowTile(popup)).toBe("image data:image/webp;base64");
});

test("gives an entry an image another one already has, in the popup too", async ({
	context,
	extensionId,
}) => {
	const popup = await openExampleLogin(context, extensionId, { detached: true });
	await setIcon(popup, async (dialog) => {
		await dialog.getByRole("button", { name: "In this vault" }).click();
		await expect(dialog.getByText("No images in this vault yet.")).toBeVisible();
		await dialog.getByRole("button", { name: "Upload" }).click();
		await dialog.getByLabel("Drop an image here, or choose one").setInputFiles(LOGO);
		await expect(dialog.getByText("Your image", { exact: true }).first()).toBeVisible();
	});
	await toList(popup);
	await seedExampleLogin(popup, "https://example.org", "Second Login");

	// The attached popup can't take an upload, but it can take this.
	await popup.setViewportSize(POPUP_SIZE);
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await entryRow(popup, "Second Login").click();
	await setIcon(popup, async (dialog) => {
		await dialog.getByRole("button", { name: "In this vault" }).click();
		const search = dialog.getByLabel("Search by entry name");
		await search.fill("second");
		await expect(dialog.getByText("No icon in this vault matches.")).toBeVisible();
		await search.fill("example");
		await dialog.getByRole("radio", { name: "Example Login", exact: true }).click();
		await expect(dialog.getByRole("radio")).toHaveAttribute("aria-checked", "true");
		await expect(dialog.getByRole("button", { name: "Set" })).toBeInViewport({ ratio: 1 });
		expect(await axeViolations(popup)).toEqual([]);
	});
	await toList(popup);
	const src = (name: string) => entryRow(popup, name).locator("img").getAttribute("src");
	expect(await src("Second Login")).toMatch(/^data:image\/webp;base64,/);
	expect(await src("Second Login")).toBe(await src("Example Login"));
});

test("says so when a file isn't an image", async ({ context, extensionId }) => {
	const popup = await openExampleLogin(context, extensionId, { detached: true });
	await popup.getByRole("button", { name: "Edit entry" }).click();
	await popup.getByRole("button", { name: "Change icon" }).click();
	const dialog = popup.getByRole("dialog");
	await dialog.getByLabel("Drop an image here, or choose one").setInputFiles({
		name: "notes.png",
		mimeType: "image/png",
		buffer: Buffer.from("not an image"),
	});
	await expect(dialog.getByRole("alert")).toHaveText("Couldn't read that image.");
	await expect(dialog.getByRole("button", { name: "Set" })).toBeDisabled();
});
