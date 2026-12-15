import { readFileSync } from "node:fs";
import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	createVault,
	enableEntryIcons,
	entryRow,
	openPopup,
	rowTile,
	seedExampleLogin,
} from "./helpers";

// Fetching a site's icon from the site (docs/entry-icons.md, "Fetching icons from the site"),
// through the real extension against a faked site: off until turned on, no redirect followed,
// nothing sent that names the user or Bramble.

const PNG = Buffer.from(
	JSON.parse(
		readFileSync(
			new URL("../../packages/core/src/entry-icons/canvas-icons.fixture.json", import.meta.url),
			"utf8",
		),
	)["chromium-png-opaque-64"].data,
	"base64",
);

interface Asked {
	url: string;
	headers: Record<string, string>;
}

/** tiny-shop.example sends its bare domain elsewhere and names its icon under www. */
async function fakeShop(context: BrowserContext): Promise<Asked[]> {
	const asked: Asked[] = [];
	await context.route(/^https:\/\/([a-z.]+\.)?(tiny-shop|elsewhere)\.example\//, async (route) => {
		const url = route.request().url();
		asked.push({ url, headers: await route.request().allHeaders() });
		if (url === "https://tiny-shop.example/") {
			return route.fulfill({ status: 301, headers: { location: "https://elsewhere.example/" } });
		}
		if (url === "https://www.tiny-shop.example/") {
			return route.fulfill({
				contentType: "text/html",
				body: '<!doctype html><head><link rel="icon" href="/icon.png" sizes="64x64"></head>',
			});
		}
		if (url === "https://www.tiny-shop.example/icon.png") {
			return route.fulfill({ contentType: "image/png", body: PNG });
		}
		return route.fulfill({ status: 404 });
	});
	return asked;
}

async function turnOnFetching(popup: Page) {
	await popup.getByRole("button", { name: "Settings" }).click();
	await popup.getByRole("button", { name: "General", exact: true }).click();
	await popup.getByRole("button", { name: "Toggle fetching site icons" }).click();
}

test("saving a login fetches its site's icon, without following the site's redirect", async ({
	context,
	extensionId,
}) => {
	const asked = await fakeShop(context);
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await enableEntryIcons(setup);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await turnOnFetching(popup);
	await popup.getByRole("button", { name: "Go back" }).click();

	await seedExampleLogin(popup, "https://tiny-shop.example/login", "Tiny Shop");
	await expect.poll(() => rowTile(popup, "Tiny Shop")).toBe("image data:image/webp;base64");
	expect(asked.map((a) => a.url)).toEqual([
		"https://tiny-shop.example/",
		"https://www.tiny-shop.example/",
		"https://www.tiny-shop.example/icon.png",
	]);
	for (const { headers } of asked) {
		expect(headers).not.toHaveProperty("cookie");
		expect(headers).not.toHaveProperty("origin");
		expect(headers).not.toHaveProperty("referer");
	}
});

test("nothing is fetched until it's on, then existing logins get theirs", async ({
	context,
	extensionId,
}) => {
	const asked = await fakeShop(context);
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await enableEntryIcons(setup);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup, "https://tiny-shop.example/login", "Tiny Shop");
	await expect(entryRow(popup, "Tiny Shop")).toBeVisible();
	expect(await rowTile(popup, "Tiny Shop")).toBe("letter");
	expect(asked).toEqual([]);

	await turnOnFetching(popup);
	expect(asked).toEqual([]);
	await popup.getByRole("button", { name: "Fetch for existing logins" }).click();
	await expect(popup.getByText("Fetching an icon for 1 login.")).toBeVisible();
	await popup.getByRole("button", { name: "Go back" }).click();
	await expect.poll(() => rowTile(popup, "Tiny Shop")).toBe("image data:image/webp;base64");
});
