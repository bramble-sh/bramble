import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	actOnPasskeyCard,
	autoLock,
	backgroundWorker,
	clickCornerAction,
	clickCornerElement,
	cornerHas,
	cornerText,
	enableSeveralVaults,
	entryRow,
	openPopup,
	pickVault,
	seedLogin,
	selectVault,
	twoVaults,
	unlock,
	vaultName,
	waitOutCardClickGuard,
} from "./helpers";

// With more than one vault, the save card says which one a new login or passkey goes in and can
// change it, and the update card says which vault a login is in. See docs/multiple-vaults.md,
// "Corner prompts".
test.beforeEach(({ context }) => enableSeveralVaults(context));

const CARD = "#bramble-corner-prompt";

// Signs in without navigating, so the card lands on this document.
const LOGIN = `<!doctype html><html><head><title>login</title></head><body>
	<form id="login">
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
		<button type="submit">Sign in</button>
	</form>
	<script>
		document.getElementById('login').addEventListener('submit', function (e) {
			e.preventDefault();
			setTimeout(function () { document.getElementById('login').remove(); }, 100);
		});
	</script>
</body></html>`;

async function openPage(context: BrowserContext, url = "https://example.com/"): Promise<Page> {
	const page = await context.newPage();
	await page.route(`${new URL(url).origin}/**`, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({ body: LOGIN, headers: { "content-type": "text/html" } })
			: route.fulfill({ status: 200, body: "" }),
	);
	await page.goto(url);
	return page;
}

async function signIn(page: Page, username: string, password: string): Promise<void> {
	await page.locator("#user").fill(username);
	await page.locator("#pass").fill(password);
	await page.getByRole("button", { name: "Sign in" }).click();
}

/** Vault 1 on screen, with Vault 2 open behind it. */
async function setUp(context: BrowserContext, extensionId: string): Promise<Page> {
	const popup = await twoVaults(context, extensionId);
	await pickVault(popup, /Vault 1/);
	await expect(vaultName(popup)).toHaveText("Vault 1");
	return popup;
}

const shownVault = (page: Page) => cornerText(page, ".tp-vault-pick");

/** Take the vault that is the menu's `nth`, from the card's vault button. */
async function takeVault(page: Page, nth: number): Promise<void> {
	await clickCornerAction(page, "toggle-vaults");
	expect(await cornerHas(page, ".tp-vault-menu")).toBe(true);
	await waitOutCardClickGuard(page);
	await clickCornerElement(page, `[data-tp-action="pick-vault"]:nth-child(${nth})`);
}

test("a new login goes in the vault picked on the card, and isn't offered again", async ({
	context,
	extensionId,
}) => {
	const popup = await setUp(context, extensionId);
	const page = await openPage(context);
	await signIn(page, "sam@example.com", "sam-pw-0001");
	await expect(page.locator(CARD)).toBeAttached();
	expect(await shownVault(page)).toBe("Vault 1");

	await takeVault(page, 2);
	expect(await shownVault(page)).toBe("Vault 2");
	await clickCornerAction(page, "save");
	await expect(page.locator(CARD)).toHaveCount(0);

	await openPopup(popup, extensionId);
	await expect(vaultName(popup)).toHaveText("Vault 1");
	await expect(popup.getByText(/^0 items$/)).toBeVisible();
	await pickVault(popup, /Vault 2/);
	await expect(entryRow(popup, "example.com")).toBeVisible();
	await pickVault(popup, /Vault 1/);

	// The same login once more, then another one: only the second is news.
	await page.bringToFront();
	await page.goto("https://example.com/");
	await page.evaluate((id) => {
		const seen = { cards: 0 };
		(window as unknown as { seen: typeof seen }).seen = seen;
		new MutationObserver((records) => {
			for (const r of records)
				for (const n of r.addedNodes) if ((n as Element).id === id) seen.cards++;
		}).observe(document.documentElement, { childList: true, subtree: true });
	}, CARD.slice(1));
	await signIn(page, "sam@example.com", "sam-pw-0001");
	await expect(page.locator("#login")).toHaveCount(0);
	await page.evaluate(
		(body) => {
			document.body.innerHTML = body;
		},
		LOGIN.match(/<form[\s\S]*<\/form>/)![0],
	);
	await page
		.locator("#login")
		.evaluate((f) => f.addEventListener("submit", (e) => e.preventDefault()));
	await signIn(page, "ama@example.com", "ama-pw-0001");
	await expect(page.locator(CARD)).toBeAttached();
	// Vault 2 has a login for the site, so it is the one suggested, though Vault 1 is on screen.
	expect(await shownVault(page)).toBe("Vault 2");
	expect(await page.evaluate(() => (window as unknown as { seen: object }).seen)).toEqual({
		cards: 1,
	});
});

test("a locked vault can be picked: it is unlocked, and the login saved in it", async ({
	context,
	extensionId,
}) => {
	const popup = await twoVaults(context, extensionId);
	await autoLock(context, popup);
	await popup.getByRole("button", { name: /Choose a different vault/i }).click();
	await selectVault(popup, /Vault 1/);

	const page = await openPage(context);
	await signIn(page, "sam@example.com", "sam-pw-0001");
	await expect(page.locator(CARD)).toBeAttached();
	expect(await shownVault(page)).toBe("Vault 1");
	expect(await cornerText(page, ".tp-btn-primary")).toBe("Save");
	await takeVault(page, 2);
	expect(await cornerText(page, ".tp-btn-primary")).toBe("Unlock & Save");
	await clickCornerAction(page, "save-unlock-first");
	await expect(page.locator(CARD)).toHaveCount(0);
	const sw = await backgroundWorker(context);
	await expect
		.poll(() =>
			sw.evaluate(async () => {
				const all = await chrome.storage.session.get(["cornerPrompt.handoff", "vault.activeId"]);
				const handoff = all["cornerPrompt.handoff"] as { vaultId: string } | undefined;
				return !!handoff && handoff.vaultId === all["vault.activeId"];
			}),
		)
		.toBe(true);

	await openPopup(popup, extensionId);
	await unlock(popup);
	await expect(popup.getByRole("status")).toHaveText(/Login saved for example\.com/);
	await expect(vaultName(popup)).toHaveText("Vault 2");
	await expect(entryRow(popup, "example.com")).toBeVisible();
	await pickVault(popup, /Vault 1/);
	await expect(popup.getByText(/^0 items$/)).toBeVisible();
});

test("a changed password goes in the vault its login is in, named on the card", async ({
	context,
	extensionId,
}) => {
	const popup = await twoVaults(context, extensionId);
	await seedLogin(popup, "Sam's login", "sam@example.com", "sam-pw-0001");
	await pickVault(popup, /Vault 1/);

	const page = await openPage(context);
	await signIn(page, "sam@example.com", "sam-pw-0002");
	await expect(page.locator(CARD)).toBeAttached();
	expect(await cornerText(page, ".tp-vault-tag")).toBe("Vault 2");
	await clickCornerAction(page, "update");
	await expect(page.locator(CARD)).toHaveCount(0);

	await openPopup(popup, extensionId);
	await pickVault(popup, /Vault 2/);
	await entryRow(popup, "Sam's login").click();
	await popup.getByRole("button", { name: "Show password", exact: true }).click();
	await expect(popup.getByText("sam-pw-0002")).toBeVisible();
});

test("a new passkey goes in the vault picked, and signs in from there", async ({
	context,
	extensionId,
}) => {
	const popup = await setUp(context, extensionId);
	await popup.evaluate(() =>
		chrome.runtime.sendMessage({
			type: "PASSKEY_PROVIDER_SET_ENABLED",
			payload: { enabled: true },
		}),
	);
	const page = await openPage(context, "http://localhost:4721/");
	const created = page.evaluate(async () => {
		const cred = (await navigator.credentials.create({
			publicKey: {
				rp: { id: "localhost", name: "Vault test" },
				user: { id: new Uint8Array([7]), name: "ama", displayName: "Ama" },
				challenge: new Uint8Array(32),
				pubKeyCredParams: [{ type: "public-key", alg: -7 }],
			},
		})) as PublicKeyCredential;
		return cred.id;
	});
	await expect(page.locator(CARD)).toBeAttached();
	expect(await shownVault(page)).toBe("Vault 1");
	await takeVault(page, 2);
	const id = await actOnPasskeyCard(page, "passkey-approve", () => created);

	const signedIn = page.evaluate(async () => {
		const cred = await navigator.credentials.get({
			publicKey: { rpId: "localhost", challenge: new Uint8Array(32) },
		});
		return (cred as PublicKeyCredential).id;
	});
	await expect(page.locator(CARD)).toBeAttached();
	expect(await cornerText(page, ".tp-vault-tag")).toBe("Vault 2");
	expect(await actOnPasskeyCard(page, "passkey-pick", () => signedIn)).toBe(id);

	await openPopup(popup, extensionId);
	await expect(vaultName(popup)).toHaveText("Vault 1");
	await expect(popup.getByText(/^0 items$/)).toBeVisible();
	await pickVault(popup, /Vault 2/);
	await expect(popup.getByText("1 item", { exact: true })).toBeVisible();
});
