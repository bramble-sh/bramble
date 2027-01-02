import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrowserContext, Frame, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	backgroundWorker,
	contentScriptCaughtUp,
	createVault,
	lock,
	openPopup,
	STRONG_PW,
	savedToList,
	seedExampleLogin,
	waitOutPickerClickGuard,
	watchContentScript,
} from "./helpers";

// Two ways to act on a site's logins besides picking one: the fill shortcut (#215), Ctrl+Shift+L
// (Cmd+Shift+L on a Mac), which fills the site's first login, or the first whose username starts
// with what is typed, and pressed again the next one (#426), also with "Autofill on web pages" off;
// and the dropdown's New login row (#213).
//
// A synthetic key press never reaches Chrome's extension shortcuts, so the test dispatches the
// command to the background's real listener, with the real tab, as the browser would.

let server: Server;
let port: number;
const site = () => `http://launch.test:${port}`;

const LOGIN = `<!doctype html><html><head><title>Sign in</title></head>
<body><form action="/login">
	<input id="user" name="username" type="text" autocomplete="username" />
	<input id="pass" name="password" type="password" autocomplete="current-password" />
	<button type="submit">Sign in</button>
</form></body></html>`;

const OTP = `<!doctype html><html><head><title>Two-step</title></head>
<body><form action="/verify">
	<input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" />
	<button type="submit">Verify</button>
</form></body></html>`;

// A sign-in in two pages: the username, then the password on its own.
const USER_STEP = `<!doctype html><html><head><title>Sign in</title></head>
<body><form action="/password-step">
	<input id="user" name="username" type="text" autocomplete="username" />
	<button type="submit">Next</button>
</form></body></html>`;

const PASSWORD_STEP = `<!doctype html><html><head><title>Password</title></head>
<body><form action="/login">
	<input id="pass" name="password" type="password" autocomplete="current-password" />
	<button type="submit">Sign in</button>
</form></body></html>`;

const PAGES: Record<string, string> = {
	"/otp": OTP,
	"/user-step": USER_STEP,
	"/password-step": PASSWORD_STEP,
};

test.beforeAll(async () => {
	server = createServer((req, res) => {
		res.writeHead(200, { "content-type": "text/html" });
		res.end(PAGES[new URL(req.url ?? "/", site()).pathname] ?? LOGIN);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
});
test.afterAll(() => server.close());

const pickerFrame = (page: Page): Frame | undefined =>
	page.frames().find((f) => f.url().includes("autofill-ui.html"));

/** `times` presses, with nothing waited for between them. */
async function pressShortcut(context: BrowserContext, times = 1): Promise<void> {
	const sw = await backgroundWorker(context);
	await sw.evaluate(
		async ({ url, times }) => {
			const [tab] = await chrome.tabs.query({ url });
			const { dispatch } = chrome.commands.onCommand as unknown as {
				dispatch: (command: string, tab?: chrome.tabs.Tab) => void;
			};
			for (let i = 0; i < times; i++) dispatch.call(chrome.commands.onCommand, "fill-login", tab);
		},
		{ url: `${site()}/*`, times },
	);
}

async function vaultWithLogin(context: BrowserContext, extensionId: string): Promise<Page> {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup, `${site()}/`);
	return popup;
}

/** The logins the several-login tests save, by username. The first is `vaultWithLogin`'s. */
const PASSWORDS: Record<string, string> = {
	"alice@example.com": "s3cr3t-pw-01",
	"bob@example.com": "another-pw-02",
	"carol@example.com": "third-pw-03",
};

async function addLogin(popup: Page, name: string, username: string): Promise<void> {
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill(name);
	await popup.getByRole("button", { name: /Add URL/i }).click();
	await popup.getByLabel("Website URL", { exact: true }).fill(`${site()}/`);
	await popup.getByLabel("Username or email", { exact: true }).fill(username);
	await popup.getByLabel("Password", { exact: true }).fill(PASSWORDS[username]!);
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await savedToList(popup);
	await expect(popup.getByText(name)).toBeVisible();
}

/** The content script is in the page. It comes in after the load, and hears no press before that. */
async function listening(page: Page): Promise<void> {
	await expect(() => watchContentScript(page)).toPass();
}

async function openSite(context: BrowserContext, path = "/"): Promise<Page> {
	const page = await context.newPage();
	await page.goto(`${site()}${path}`);
	await page.bringToFront();
	await listening(page);
	return page;
}

test("the shortcut fills the page's login", async ({ context, extensionId }) => {
	await vaultWithLogin(context, extensionId);
	const page = await openSite(context);
	await pressShortcut(context);
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");
	await expect(page.locator("#user")).toHaveValue("alice@example.com");
});

test("it fills with Autofill on web pages off", async ({ context, extensionId }) => {
	await vaultWithLogin(context, extensionId);
	const sw = await backgroundWorker(context);
	await sw.evaluate(() => chrome.storage.local.set({ "pref.autofillEnabled": false }));
	const page = await openSite(context);
	// Off, a click into the field shows no dropdown, once whatever it asked is answered.
	await page.locator("#user").click();
	await contentScriptCaughtUp(page);
	expect(pickerFrame(page)).toBeUndefined();
	await pressShortcut(context);
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");
});

test("with several logins it fills the first, or the one whose username starts with what's typed", async ({
	context,
	extensionId,
}) => {
	const popup = await vaultWithLogin(context, extensionId);
	await addLogin(popup, "Second Login", "bob@example.com");

	const page = await openSite(context);
	await pressShortcut(context);
	await expect(page.locator("#pass")).toHaveValue(/^(s3cr3t-pw-01|another-pw-02)$/);
	const first = await page.locator("#user").inputValue();

	// Typed "bo": bob's login, whichever came first.
	await page.reload();
	await page.locator("#user").fill("bo");
	await pressShortcut(context);
	await expect(page.locator("#user")).toHaveValue("bob@example.com");
	await expect(page.locator("#pass")).toHaveValue("another-pw-02");

	// Typed "al": alice's.
	await page.reload();
	await page.locator("#user").fill("al");
	await pressShortcut(context);
	await expect(page.locator("#user")).toHaveValue("alice@example.com");
	expect(["alice@example.com", "bob@example.com"]).toContain(first);
});

/** Presses once and returns the username it filled in place of `before`, with its own password. */
async function pressForNext(context: BrowserContext, page: Page, before: string): Promise<string> {
	await pressShortcut(context);
	await expect(page.locator("#user")).not.toHaveValue(before);
	const username = await page.locator("#user").inputValue();
	await expect(page.locator("#pass")).toHaveValue(PASSWORDS[username]!);
	return username;
}

test("pressed again it fills the site's next login, and after the last the first", async ({
	context,
	extensionId,
}) => {
	const popup = await vaultWithLogin(context, extensionId);
	await addLogin(popup, "Second Login", "bob@example.com");
	await addLogin(popup, "Third Login", "carol@example.com");

	const page = await openSite(context);
	const first = await pressForNext(context, page, "");
	const second = await pressForNext(context, page, first);
	const third = await pressForNext(context, page, second);
	expect([first, second, third].sort()).toEqual(Object.keys(PASSWORDS));
	expect(await pressForNext(context, page, third)).toBe(first);

	// Typed over, it goes by what's typed again, then on from there.
	await page.locator("#user").fill(third.slice(0, 2));
	expect(await pressForNext(context, page, third.slice(0, 2))).toBe(third);
	expect(await pressForNext(context, page, third)).toBe(first);

	// Two presses as fast as they come are two logins on.
	await page.reload();
	await listening(page);
	await pressShortcut(context, 2);
	await expect(page.locator("#user")).toHaveValue(second);
	await expect(page.locator("#pass")).toHaveValue(PASSWORDS[second]!);

	// The same with "Autofill on web pages" off, where each press opens the page to one fill.
	const sw = await backgroundWorker(context);
	await sw.evaluate(() => chrome.storage.local.set({ "pref.autofillEnabled": false }));
	await page.reload();
	await listening(page);
	expect(await pressForNext(context, page, "")).toBe(first);
	expect(await pressForNext(context, page, first)).toBe(second);
});

test("a password page takes the login the shortcut filled on the username page before it", async ({
	context,
	extensionId,
}) => {
	const popup = await vaultWithLogin(context, extensionId);
	await addLogin(popup, "Second Login", "bob@example.com");

	const page = await openSite(context, "/user-step");
	const user = page.locator("#user");
	await pressShortcut(context);
	await expect(user).not.toHaveValue("");
	const first = await user.inputValue();
	await pressShortcut(context);
	await expect(user).not.toHaveValue(first);
	const second = await user.inputValue();

	await page.getByRole("button", { name: "Next" }).click();
	await expect(page.locator("#pass")).toHaveValue("");
	await listening(page);
	await pressShortcut(context);
	await expect(page.locator("#pass")).toHaveValue(PASSWORDS[second]!);
});

// #213: under a site's logins, a row that opens Bramble's form to save another one, with the site
// and a name filled in.
test("the dropdown's New login row opens the create form for the site", async ({
	context,
	extensionId,
}) => {
	await vaultWithLogin(context, extensionId);
	const page = await openSite(context);
	await page.locator("#user").click();
	await expect.poll(() => pickerFrame(page), { timeout: 10_000 }).toBeDefined();
	const row = pickerFrame(page)?.locator("[data-tp-new-login]");
	if (!row) throw new Error("no picker");
	await expect(row).toBeVisible();
	// A button, not a bare link: it has a wash. Its label sits as far from the divider above it as
	// from the menu's bottom edge.
	const look = await row.evaluate((button) => {
		const b = button.getBoundingClientRect();
		const line = b.top + Number.parseFloat(getComputedStyle(button, "::before").top) + 1;
		const list = button.closest(".tp-list")!;
		const inner =
			list.getBoundingClientRect().bottom -
			Number.parseFloat(getComputedStyle(list).borderBottomWidth);
		return {
			wash: getComputedStyle(button).backgroundColor !== "rgba(0, 0, 0, 0)",
			above: b.top - line,
			below: inner - b.bottom,
		};
	});
	expect(look.wash).toBe(true);
	expect(look.above).toBeGreaterThan(0);
	expect(look.above).toBeCloseTo(look.below, 0);

	await waitOutPickerClickGuard(page);
	const [form] = await Promise.all([context.waitForEvent("page"), row.click()]);
	await expect(form.getByRole("heading", { name: "New Login" })).toBeVisible();
	await expect(form.getByLabel("Website URL", { exact: true })).toHaveValue(site());
	await expect(form.getByLabel("Name", { exact: true })).toHaveValue("launch.test");
});

test("on a 2FA field the shortcut fills the site's code", async ({ context, extensionId }) => {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	await openPopup(popup, extensionId);
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill("With 2FA");
	await popup.getByRole("button", { name: /Add URL/i }).click();
	await popup.getByLabel("Website URL", { exact: true }).fill(`${site()}/`);
	await popup.getByLabel("Username or email", { exact: true }).fill("alice@example.com");
	await popup.getByLabel("Password", { exact: true }).fill("s3cr3t-pw-01");
	await popup.getByLabel("Authenticator key (TOTP)", { exact: true }).fill("JBSWY3DPEHPK3PXP");
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await savedToList(popup);
	await expect(popup.getByText("With 2FA")).toBeVisible();

	const page = await context.newPage();
	await page.goto(`${site()}/otp`);
	await page.bringToFront();
	await page.locator("#code").focus();
	await pressShortcut(context);
	await expect(page.locator("#code")).toHaveValue(/^\d{6}$/);
});

/** Locked vault with page autofill off, and a sign-in tab focused on its username field. */
async function lockedSite(
	context: BrowserContext,
	extensionId: string,
	openPopupMode: "popup" | "detached",
) {
	const popup = await vaultWithLogin(context, extensionId);
	const sw = await backgroundWorker(context);
	await sw.evaluate(() => chrome.storage.local.set({ "pref.autofillEnabled": false }));
	if (openPopupMode === "popup") {
		// Playwright cannot interact with Chrome's native toolbar popup directly; open a
		// non-detached popup.html so the full POPOUT_CLAIM_UNLOCK_POPUP -> window.close() path runs.
		await sw.evaluate(() => {
			chrome.action.openPopup = async () => {
				await chrome.windows.create({
					url: chrome.runtime.getURL("popup.html"),
					type: "popup",
					focused: true,
				});
			};
		});
	} else if (process.platform !== "linux") {
		await sw.evaluate(() => {
			chrome.action.openPopup = () => Promise.reject(new Error("unavailable"));
		});
	}
	await lock(popup);
	await popup.close();

	const page = await openSite(context);
	await page.locator("#user").click();
	return { page, sw };
}

async function waitForUnlockPage(
	context: BrowserContext,
	match: (url: string) => boolean,
): Promise<Page> {
	await expect
		.poll(() => context.pages().filter((p) => match(p.url())).length, { timeout: 20_000 })
		.toBe(1);
	return context.pages().find((p) => match(p.url()))!;
}

async function unlockIn(view: Page): Promise<void> {
	await expect(view.getByLabel("Master password", { exact: true })).toBeVisible({
		timeout: 20_000,
	});
	await view.locator('input[type="password"]').first().fill(STRONG_PW);
	await view.getByRole("button", { name: "Unlock Vault" }).click();
	await expect.poll(() => view.isClosed(), { timeout: 15_000 }).toBe(true);
}

test("locked, the shortcut opens the unlock popup, closes it on unlock, and fills the page", async ({
	context,
	extensionId,
}) => {
	// Chromium on Linux unlocks in a detached window (#281), covered by the test below.
	test.skip(process.platform === "linux", "Linux Chromium unlocks in a detached window");
	const { page, sw } = await lockedSite(context, extensionId, "popup");

	await pressShortcut(context);
	const unlockPage = await waitForUnlockPage(context, (url) => url.endsWith("/popup.html"));
	await expect
		.poll(() =>
			sw.evaluate(
				async () =>
					(
						(await chrome.storage.session.get("popout.unlockPopup"))["popout.unlockPopup"] as
							| { phase?: string }
							| undefined
					)?.phase,
			),
		)
		.toBe("open");

	await unlockIn(unlockPage);
	await expect(page.locator("#user")).toHaveValue("alice@example.com", { timeout: 15_000 });
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");
});

test("locked, the shortcut unlocks in a detached window and fills the page on unlock", async ({
	context,
	extensionId,
}) => {
	const { page } = await lockedSite(context, extensionId, "detached");

	await pressShortcut(context);
	const unlockWin = await waitForUnlockPage(context, (url) => url.includes("detached=1"));
	await unlockIn(unlockWin);
	await expect(page.locator("#user")).toHaveValue("alice@example.com", { timeout: 15_000 });
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");
});

test("locked, a press does not fill a page reloaded before the unlock", async ({
	context,
	extensionId,
}) => {
	const { page, sw } = await lockedSite(context, extensionId, "detached");

	await pressShortcut(context);
	const unlockWin = await waitForUnlockPage(context, (url) => url.includes("detached=1"));
	// The press belonged to the page as it was; the reloaded page is another document.
	await page.reload();
	await listening(page);
	await page.locator("#user").click();

	await unlockIn(unlockWin);
	await expect
		.poll(() =>
			sw.evaluate(
				async () =>
					(await chrome.storage.session.get("shortcut.pendingFill"))["shortcut.pendingFill"],
			),
		)
		.toBeUndefined();
	await page.bringToFront();
	await contentScriptCaughtUp(page);
	await page.waitForTimeout(500);
	await expect(page.locator("#user")).toHaveValue("");
	await expect(page.locator("#pass")).toHaveValue("");
});
