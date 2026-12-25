import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	contentScriptCaughtUp,
	createVault,
	drawnMarks,
	enableIdentities,
	openPopup,
	seedIdentity,
	watchContentScript,
} from "./helpers";

// Forms that ask for a name or an address and are not asking about the person filling them in:
// no mark and no identity menu, even for someone with identities. docs/identities.md, "When a
// section is an identity form".

const COEP = {
	"content-type": "text/html",
	"cross-origin-embedder-policy": "require-corp",
	"cross-origin-opener-policy": "same-origin",
};
const HOST = "#bramble-autofill-dropdown";

const doc = (body: string) =>
	`<!doctype html><html lang="en"><head><title>Page</title></head><body>${body}</body></html>`;

const PAGES: [name: string, html: string, field: string][] = [
	[
		"a newsletter sign-up",
		doc(
			`<form><label for="f">First name</label><input id="f"><label for="e">Email</label><input id="e" type="email"><button>Subscribe</button></form>`,
		),
		"#f",
	],
	[
		"a people search",
		doc(
			`<form role="search" action="/search"><label for="n">Name</label><input id="n"><label for="c">City</label><input id="c"><label for="s">State</label><input id="s"><button>Search</button></form>`,
		),
		"#n",
	],
	[
		"a sign-in",
		doc(
			`<form><label for="n">Name</label><input id="n"><label for="e">Email</label><input id="e" type="email" autocomplete="username"><label for="t">Phone</label><input id="t" type="tel"><label for="p">Password</label><input id="p" type="password" autocomplete="current-password"><button>Sign in</button></form>`,
		),
		"#n",
	],
	[
		"a crypto withdrawal",
		doc(
			`<form><label for="w">Wallet address</label><input id="w"><label for="m">Amount</label><input id="m"><label for="o">Memo</label><input id="o"><label for="nw">Network</label><select id="nw"><option>Ethereum</option></select><button>Withdraw</button></form>`,
		),
		"#w",
	],
];

async function setUp(context: BrowserContext, extensionId: string) {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await enableIdentities(popup);
	await seedIdentity(popup, {
		name: "Jane",
		first: "Jane",
		last: "Doe",
		email: "jane@example.com",
		street: "1 Main St",
		city: "Toronto",
		region: "Ontario",
		postal: "M5V 2T6",
		country: "CA",
	});
	// Icon mode, so a mark would be drawn wherever there is something to offer.
	await popup.evaluate(() => chrome.storage.local.set({ "pref.autofillTrigger": "icon" }));
	await popup.close();
}

async function serve(page: Page, html: string): Promise<void> {
	await page.context().unrouteAll({ behavior: "ignoreErrors" });
	await page
		.context()
		.route(/example\.com/, (route) =>
			route.request().resourceType() === "document"
				? route.fulfill({ body: html, headers: COEP })
				: route.fulfill({ status: 200, body: "" }),
		);
}

test("offers no identity on forms that aren't asking about the person", async ({
	context,
	extensionId,
}) => {
	await setUp(context, extensionId);
	const page = await context.newPage();
	for (const [name, html, field] of PAGES) {
		await serve(page, html);
		await page.goto(`https://example.com/${encodeURIComponent(name)}`);
		await expect(() => watchContentScript(page)).toPass();
		await page.locator(field).focus();
		await page.keyboard.press("Alt+ArrowDown");
		// Whatever the keys asked is answered and handled: marks or a menu it called for are up.
		await contentScriptCaughtUp(page);
		await expect(drawnMarks(page), name).toHaveCount(0);
		await expect(page.locator(HOST), name).toBeHidden();
	}
});
