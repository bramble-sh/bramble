import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	actOnPasskeyCard,
	clickCornerAction,
	cornerBox,
	createVault,
	framesPass,
	markCenter,
	markOn,
	markPartSize,
	openPopup,
	savedToList,
	seedExampleCard,
	seedExampleLogin,
	waitOutPickerClickGuard,
} from "./helpers";

// Vault text in the UI Bramble draws in a page's own document (the picker's shadow fallback and
// the corner cards) is CSS generated content, not text nodes. The page's text search
// (`window.find`) and a user's drag-selection then reach none of it, while the user and assistive
// technology still get all of it. Each check also finds a label of the same UI, so a UI that isn't
// up can't pass. The Firefox half is e2e/firefox/page-ui-text.mjs.

const COEP = {
	"content-type": "text/html",
	"cross-origin-embedder-policy": "require-corp",
	"cross-origin-opener-policy": "same-origin",
};

const LOGIN = `<!doctype html><html><head><title>login</title></head><body>
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
	</form>
</body></html>`;

const CHECKOUT = `<!doctype html><html><head><title>checkout</title></head><body>
	<form>
		<input id="num" name="cardnumber" autocomplete="cc-number" />
		<input id="exp" name="expiry" autocomplete="cc-exp" />
		<input id="cvv" name="cvv" autocomplete="cc-csc" />
	</form>
</body></html>`;

const CHANGE = `<!doctype html><html><head><title>change password</title></head><body>
	<form id="change">
		<input id="cur" name="current-password" type="password" autocomplete="current-password" />
		<input id="new" name="new-password" type="password" autocomplete="new-password" />
		<input id="confirm" name="confirm-password" type="password" autocomplete="new-password" />
		<button type="submit">Change password</button>
	</form>
	<script>
		document.getElementById('change').addEventListener('submit', function (e) {
			e.preventDefault();
			setTimeout(function () { document.getElementById('change').remove(); }, 100);
		});
	</script>
</body></html>`;

/** Serve example.com: COEP keeps the picker's extension frame out, so the shadow fallback draws. */
async function serve(page: Page, routes: Record<string, string>, headers = COEP): Promise<void> {
	await page.context().route(/example\.com/, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({
					body: routes[new URL(route.request().url()).pathname] ?? "",
					headers,
				})
			: route.fulfill({ status: 200, body: "" }),
	);
}

/** Focus `field` from script, as a page can, until the shadow fallback shows `row`. Right after
 *  the popup closes the picker can still answer with its locked row; focusing again asks again. */
async function openFallback(page: Page, field: string, row: string): Promise<void> {
	const host = page.locator("#bramble-autofill-dropdown");
	await expect(async () => {
		await page.evaluate((sel) => {
			(document.activeElement as HTMLElement | null)?.blur();
			document.querySelector<HTMLElement>(sel)?.focus();
		}, field);
		await expect(host).toBeAttached({ timeout: 2000 });
		await expect.poll(() => accessibleNames(page), { timeout: 2000 }).toContain(row);
	}).toPass({ timeout: 25_000 });
}

/** Which of `texts` the page's own text search finds, each searched from the top. */
function pageFinds(page: Page, texts: string[]): Promise<string[]> {
	return page.evaluate((texts) => {
		const selection = window.getSelection()!;
		const found = texts.filter((text) => {
			selection.removeAllRanges();
			return (window as unknown as { find(s: string): boolean }).find(text);
		});
		selection.removeAllRanges();
		return found;
	}, texts);
}

/** Drag-select across the corner card from `from` to the end of `to`, and return what the page's
 *  own selection then holds. */
async function dragSelect(page: Page, from: string, to: string): Promise<string> {
	const start = await cornerBox(page, from);
	const end = await cornerBox(page, to);
	await page.mouse.move(start.x + 1, start.y + start.height / 2);
	await page.mouse.down();
	await page.mouse.move(end.x + end.width - 2, end.y + end.height - 2, { steps: 8 });
	await page.mouse.up();
	return page.evaluate(() => String(window.getSelection()));
}

/** How many nodes the accessibility tree exposes whose name starts with `name`. */
async function exposedNamed(page: Page, name: string): Promise<number> {
	const cdp = await page.context().newCDPSession(page);
	try {
		const { nodes } = (await cdp.send("Accessibility.getFullAXTree")) as {
			nodes: { ignored?: boolean; name?: { value?: unknown } }[];
		};
		return nodes.filter((n) => !n.ignored && String(n.name?.value ?? "").startsWith(name)).length;
	} finally {
		await cdp.detach();
	}
}

/** Every name in the page's accessibility tree, closed shadow roots included. */
async function accessibleNames(page: Page): Promise<string> {
	const cdp = await page.context().newCDPSession(page);
	try {
		const { nodes } = (await cdp.send("Accessibility.getFullAXTree")) as {
			nodes: { name?: { value?: unknown } }[];
		};
		return nodes.map((n) => String(n.name?.value ?? "")).join("\n");
	} finally {
		await cdp.detach();
	}
}

test("the fallback picker's rows are read out, and the page's text search finds none of them", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleCard(popup);
	await seedExampleLogin(popup);
	await popup.close();

	const page = await context.newPage();
	await serve(page, { "/checkout": CHECKOUT, "/login": LOGIN });

	await page.goto("https://example.com/checkout");
	await openFallback(page, "#num", "•••• 4242");
	expect(await accessibleNames(page)).toContain("Personal Visa");
	expect(await pageFinds(page, ["Personal Visa", "4242"])).toEqual([]);

	await page.goto("https://example.com/login");
	await openFallback(page, "#user", "alice@example.com");
	expect(await accessibleNames(page)).toContain("Example Login");
	expect(await pageFinds(page, ["Example Login", "alice@example.com", "New login"])).toEqual([
		"New login",
	]);
});

test("the update card's logins are read out, and the page can neither find nor select them", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	for (const [name, username, password] of [
		["Org account", "org@example.com", "Org-Acct-Pw-1"],
		["Family account", "family@example.com", "Family-Old-Pw-1"],
	] as const) {
		await popup.getByRole("button", { name: /Add New/i }).click();
		await popup.getByRole("button", { name: /Add a new login/i }).click();
		await popup.getByLabel("Name", { exact: true }).fill(name);
		await popup.getByRole("button", { name: /Add URL/i }).click();
		await popup.getByLabel("Website URL", { exact: true }).fill("https://example.com");
		await popup.getByLabel("Username or email", { exact: true }).fill(username);
		await popup.getByLabel("Password", { exact: true }).fill(password);
		await popup.getByRole("button", { name: /Save Login/i }).click();
		await savedToList(popup);
		await expect(popup.getByText(name, { exact: true })).toBeVisible();
	}

	const page = await context.newPage();
	await serve(page, { "/account/password": CHANGE }, { "content-type": "text/html" });
	await page.goto("https://example.com/account/password");
	await page.locator("#cur").fill("Family-Old-Pw-1");
	await page.locator("#new").fill("Family-New-Pw-2");
	await page.locator("#confirm").fill("Family-New-Pw-2");
	await page.getByRole("button", { name: "Change password" }).click();
	await expect(page.locator("#bramble-corner-prompt")).toBeAttached({ timeout: 10_000 });

	const logins = ["Org account", "org@example.com", "Family account", "family@example.com"];
	const names = await accessibleNames(page);
	for (const text of logins) expect(names).toContain(text);
	// Each radio's name, which only the label's text joined with a space makes.
	expect(names).toContain("Org account org@example.com");
	expect(names).toContain("Family account family@example.com");
	expect(await pageFinds(page, [...logins, "Save as new"])).toEqual(["Save as new"]);

	const selected = await dragSelect(page, ".tp-title", ".tp-candidates");
	expect(selected).toContain("Update an existing login?");
	for (const text of logins) expect(selected).not.toContain(text);
});

test("the passkey card's accounts are read out, and the page's text search finds none of them", async ({
	context,
	extensionId,
}) => {
	const setup = await context.newPage();
	await createVault(setup, extensionId);
	await setup.evaluate(() =>
		chrome.runtime.sendMessage({
			type: "PASSKEY_PROVIDER_SET_ENABLED",
			payload: { enabled: true },
		}),
	);
	await context.route(/^http:\/\/localhost:4721\//, (route) =>
		route.fulfill({
			body: "<!doctype html><title>t</title>",
			headers: { "content-type": "text/html" },
		}),
	);
	const page = await context.newPage();
	await page.goto("http://localhost:4721/");
	await actOnPasskeyCard(page, "passkey-approve", () =>
		page.evaluate(async () => {
			await navigator.credentials.create({
				publicKey: {
					rp: { id: "localhost", name: "Text test" },
					user: { id: new Uint8Array([9]), name: "ada.lovelace@example.com", displayName: "Ada" },
					challenge: new Uint8Array(32),
					pubKeyCredParams: [{ type: "public-key", alg: -7 }],
				},
			});
		}),
	);

	const signIn = page.evaluate(async () => {
		try {
			await navigator.credentials.get({
				publicKey: { rpId: "localhost", challenge: new Uint8Array(32) },
			});
			return "signed in";
		} catch (e) {
			return (e as Error).name;
		}
	});
	await expect(page.locator("#bramble-corner-prompt")).toBeAttached({ timeout: 10_000 });
	await expect.poll(() => accessibleNames(page)).toContain("AL ada.lovelace@example.com");
	expect(await pageFinds(page, ["ada.lovelace@example.com", "Use your passkey"])).toEqual([
		"Use your passkey",
	]);

	await clickCornerAction(page, "passkey-dismiss");
	expect(await signIn).toBe("NotAllowedError");
});

/** What the page can read of how big the parts of `host` are, restyled to let them spread. */
function pageMeasures(page: Page, host: string): Promise<number[]> {
	return page.evaluate((selector) => {
		const el = document.querySelector<HTMLElement>(selector)!;
		const box = el.getBoundingClientRect();
		return [
			box.width,
			box.height,
			el.scrollWidth,
			el.scrollHeight,
			document.documentElement.scrollWidth,
			document.documentElement.scrollHeight,
		];
	}, host);
}

test("the page can't measure the row that is read out, or the name on the pick chip", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	// The chip rides a mark, which only the quiet mode draws.
	await popup.evaluate(() => chrome.storage.local.set({ "pref.autofillTrigger": "icon" }));

	const page = await context.newPage();
	// Without the marks' entrance, which changes their size on its own.
	await page.emulateMedia({ reducedMotion: "reduce" });
	await serve(page, { "/login": LOGIN }, { "content-type": "text/html" });
	await page.goto("https://example.com/login");
	const user = page.locator("#user");
	const mark = `#${await (await markOn(user)).getAttribute("id")}`;
	await page.addStyleTag({
		content: `
			[id^="bml-"], ${mark} { overflow: visible !important; clip-path: none !important;
				font-size: 40px !important; letter-spacing: 9px !important; contain: none !important }
			[id^="bml-"] { width: max-content !important; height: max-content !important }
			${mark} { direction: rtl !important; --mark-size: 3000px !important }`,
	});
	const quiet = await pageMeasures(page, '[id^="bml-"]');
	await user.focus();
	await page.keyboard.press("Alt+ArrowDown");
	await expect(async () => {
		await page.keyboard.press("ArrowDown");
		await expect
			.poll(() => accessibleNames(page), { timeout: 1000 })
			.toContain("alice@example.com");
	}).toPass();
	expect(await pageMeasures(page, '[id^="bml-"]')).toEqual(quiet);

	const plain = await pageMeasures(page, mark);
	await page.keyboard.press("Enter");
	await expect(user).toHaveValue("alice@example.com");
	await expect
		.poll(() =>
			markPartSize(page, user, ".pick").then(
				(size) => size.width,
				() => 0,
			),
		)
		.toBeGreaterThan(0);
	expect(await pageMeasures(page, mark)).toEqual(plain);
});

// Every family name the page-side UI asks for or could fall back to, and the generic keywords as
// quoted names. A page may declare a font under any of them; one it declares under a name our UI
// draws with starts loading, which the page sees in document.fonts.
const CLAIMED = [
	"-apple-system",
	"BlinkMacSystemFont",
	"Segoe UI",
	"Roboto",
	"Helvetica",
	"Arial",
	"system-ui",
	"sans-serif",
	"ui-monospace",
	"SFMono-Regular",
	"SF Mono",
	"Menlo",
	"Consolas",
	"monospace",
];

function withPageFonts(body: string): string {
	const faces = [...CLAIMED, "Page Own"]
		.map((f, i) => `@font-face { font-family: "${f}"; src: url(/fonts/${i}.woff2); }`)
		.join("\n");
	return `<!doctype html><html><head><style>${faces}
		body, input, button { font-family: serif; }</style></head><body>${body}
		<p id="own" hidden style='font-family: "Page Own"'>own</p></body></html>`;
}

/** The page's own fonts that something on the page has drawn with. */
function fontsDrawn(page: Page): Promise<string[]> {
	return page.evaluate(() =>
		[...document.fonts]
			.filter((f) => f.status !== "unloaded")
			.map((f) => f.family.replace(/^"|"$/g, "")),
	);
}

test("the page's own fonts draw none of the fallback picker or the save card", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleCard(popup);
	await popup.close();

	const page = await context.newPage();
	await serve(page, {
		"/checkout": withPageFonts(`<form>
			<input id="num" name="cardnumber" autocomplete="cc-number" />
			<input id="exp" name="expiry" autocomplete="cc-exp" />
			<input id="cvv" name="cvv" autocomplete="cc-csc" />
		</form>`),
		"/signup": withPageFonts(`<form>
			<input id="email" name="email" type="email" autocomplete="email" />
			<input id="pass" name="password" type="password" autocomplete="new-password" />
			<button type="submit">Create account</button>
		</form>`),
		"/login": withPageFonts(`<form id="login">
			<input id="user" name="username" type="text" autocomplete="username" />
			<input id="pass" name="password" type="password" autocomplete="current-password" />
			<button type="submit">Sign in</button>
		</form>
		<script>
			document.getElementById('login').addEventListener('submit', function (e) {
				e.preventDefault();
				setTimeout(function () { document.getElementById('login').remove(); }, 100);
			});
		</script>`),
	});

	await page.goto("https://example.com/checkout");
	await openFallback(page, "#num", "•••• 4242");
	// Laid out by now, as its text is read off the accessibility tree; a frame on, a face it took
	// from the page would be loading.
	await framesPass(page);
	expect(await fontsDrawn(page)).toEqual([]);

	await page.goto("https://example.com/signup");
	await openFallback(page, "#pass", "Use suggested password");
	// Laid out by now, as its text is read off the accessibility tree; a frame on, a face it took
	// from the page would be loading.
	await framesPass(page);
	expect(await fontsDrawn(page)).toEqual([]);

	await page.goto("https://example.com/login");
	await page.locator("#user").fill("alice@example.com");
	await page.locator("#pass").fill("Al1ce-Keys-Pw");
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page.locator("#bramble-corner-prompt")).toBeAttached({ timeout: 10_000 });
	await expect.poll(() => accessibleNames(page)).toContain("Save New Login");
	// Laid out by now, as its text is read off the accessibility tree; a frame on, a face it took
	// from the page would be loading.
	await framesPass(page);
	expect(await fontsDrawn(page)).toEqual([]);

	// The page's own text in a face it declared loads that face, so a draw would have shown.
	await page.evaluate(() => {
		document.getElementById("own")!.hidden = false;
	});
	await expect.poll(() => fontsDrawn(page)).toEqual(["Page Own"]);
});

test("the in-field mark's badge and pick chip are read out, and the page finds and draws none of them", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	// A second login, for a badge: one entry is what the mark itself says.
	await seedExampleLogin(popup, "https://example.com", "Work Login");
	await popup.evaluate(() => chrome.storage.local.set({ "pref.autofillTrigger": "icon" }));
	await popup.close();

	const page = await context.newPage();
	// No COEP: the mark draws in the page's document whatever the picker's renderer.
	await serve(
		page,
		{
			"/login": withPageFonts(`<form>
				<input id="user" name="username" type="text" autocomplete="username" style="width:320px;height:40px" />
				<input id="pass" name="password" type="password" autocomplete="current-password" style="width:320px;height:40px" />
			</form>`),
		},
		{ "content-type": "text/html" },
	);
	await page.goto("https://example.com/login");
	await expect(async () => {
		await page.locator("#user").click();
		await markOn(page.locator("#user"), 2000);
	}).toPass({ timeout: 20_000 });
	await markOn(page.locator("#pass"));
	// The button's name says what a click does, and carries the badge's count.
	await expect.poll(() => accessibleNames(page)).toContain("Bramble: show the autofill menu (2)");
	// Both fields wear a mark, but only the one on the field the user is in is read out: the
	// other is the same button with nothing to say which field it is for.
	await expect.poll(() => exposedNamed(page, "Bramble: show the autofill menu")).toBe(1);

	const at = await markCenter(page.locator("#user"));
	await page.mouse.click(at.x, at.y);
	const frame = () => page.frames().find((f) => f.url().includes("autofill-ui.html"));
	await expect.poll(frame, { timeout: 10_000 }).toBeDefined();
	await expect(frame()!.locator("[data-entry-id]")).toHaveCount(2, { timeout: 10_000 });
	await waitOutPickerClickGuard(page);
	await frame()!.locator("[data-entry-id]", { hasText: "Example Login" }).click();
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");

	// The chip holds the entry name for 2s and the live region announces it.
	await expect.poll(() => accessibleNames(page)).toContain("Example Login");
	expect(await pageFinds(page, ["Example Login"])).toEqual([]);
	expect(await fontsDrawn(page)).toEqual([]);
});
