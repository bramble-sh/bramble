import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	cornerColors,
	createVault,
	expectUnlocked,
	inContentScript,
	openPopup,
	stopBackgroundWorker,
} from "./helpers";

// Extension storage holds the vault files and every setting, for the extension's own pages. The
// content script gets the three values it draws by from the background, and pages show them as before.

const LOGIN = `<!doctype html><html><head><title>login</title></head><body>
	<form id="login">
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
		<button type="submit">Sign in</button>
	</form>
	<script>
		document.getElementById('login').addEventListener('submit', function (e) {
			e.preventDefault();
			document.getElementById('login').remove();
		});
	</script>
</body></html>`;

async function openSite(context: BrowserContext): Promise<Page> {
	await context.route(/example\.com/, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({ body: LOGIN, headers: { "content-type": "text/html" } })
			: route.fulfill({ status: 200, body: "" }),
	);
	const page = await context.newPage();
	await page.goto("https://example.com/");
	return page;
}

/** What the content script's world gets from extension storage: how many values, or a refusal. */
const read = (page: Page) =>
	inContentScript<string>(
		page,
		`chrome.storage.local.get(null).then((all) => Object.keys(all).length + " values", () => "refused")`,
	);
const write = (page: Page) =>
	inContentScript<string>(
		page,
		`chrome.storage.local.set({ "pref.autoLockMinutes": 0 }).then(() => "written", () => "refused")`,
	);

test("a page's content script can neither read nor write extension storage", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	const page = await openSite(context);
	expect(await read(page)).toBe("refused");
	expect(await write(page)).toBe("refused");

	// The same once the background has stopped, before anything starts it again.
	await stopBackgroundWorker(page);
	expect(await read(page)).toBe("refused");
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
});

test("the save card still takes the Theme mode, when the background had stopped too", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await popup.getByRole("button", { name: "Settings", exact: true }).click();
	await popup.getByLabel("Mode", { exact: true }).selectOption("dark");
	await popup.getByLabel("Colors", { exact: true }).selectOption("catppuccin-mocha");
	// Saved, through the background, before it is stopped.
	await expect
		.poll(() =>
			popup.evaluate(async () => {
				const { "display.colors": colors } = await chrome.storage.local.get("display.colors");
				return (colors as { dark?: { card?: string } } | undefined)?.dark?.card;
			}),
		)
		.toBe("#313244");

	const page = await openSite(context);
	await stopBackgroundWorker(page);
	await page.reload();
	await page.locator("#user").fill("alice@example.com");
	await page.locator("#pass").fill("Alice-Pw-0001");
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect
		.poll(() => cornerColors(page, ".tp-card"), { timeout: 10_000 })
		.toEqual({ background: "rgb(49, 50, 68)", ink: "rgb(205, 214, 244)", dark: true });
});
