import { readFileSync } from "node:fs";
import {
	type BrowserContext,
	type CDPSession,
	expect,
	type Frame,
	type Locator,
	type Page,
	type Worker,
} from "@playwright/test";
import {
	endPaddingInUse,
	markBaseInset,
	markMetrics,
	reservedAtEnd,
} from "../../clients/extension/src/content/mark";

export const optionsUrl = (id: string) => `chrome-extension://${id}/options.html`;
export const popupUrl = (id: string) => `chrome-extension://${id}/popup.html`;

/** Whether `url` is on exactly `origin`; a prefix test would also accept `origin` + ".evil.test". */
export function onOrigin(url: string, origin: string): boolean {
	try {
		return new URL(url).origin === origin;
	} catch {
		return false;
	}
}

/** A strong master password that clears the weak-password gate (so "Create vault" enables). */
export const STRONG_PW = "Zx9-mQ2-vLp7-wK4-tR8";

/**
 * Create the first vault through the full-tab options setup flow (which the popup's "Create your
 * vault" opens). Leaves the vault created and unlocked. Pass through the recovery-code screen.
 */
/** The picker drops clicks in its first 500 ms on screen, after it moves, and (Chromium) in the
 *  500 ms after the browser first sees it fully drawn, once its open animation ends, since a page
 *  could put it under a click already in flight. Wait that out before clicking a row. */
export async function waitOutPickerClickGuard(page: Page): Promise<void> {
	await page.waitForTimeout(1100);
}

export async function createVault(page: Page, extensionId: string, password = STRONG_PW) {
	await page.goto(optionsUrl(extensionId));
	await expect(page.locator("#root")).not.toBeEmpty();
	await page.locator('input[type="password"]').first().fill(password);
	await page.locator('input[type="password"]').nth(1).fill(password);
	await page.getByRole("button", { name: "Create vault" }).click();
	await page.getByRole("button", { name: /I've saved it/i }).click();
	await expect(page.getByRole("heading", { name: /Vault ready/i })).toBeVisible();
}

/** Open the popup UI and wait for the app to mount. `detached` opens it as the pop-out window. */
/** The size the extension opens its pop-out window at (background/popout.ts). A test page is a
 * 1280px tab, and at that width the pop-out shows two panes, which is not where it starts. */
export const POPOUT_SIZE = { width: 500, height: 600 };

export async function openPopup(
	page: Page,
	extensionId: string,
	opts: { detached?: boolean } = {},
) {
	if (opts.detached) await page.setViewportSize(POPOUT_SIZE);
	await page.goto(`${popupUrl(extensionId)}${opts.detached ? "?detached=1" : ""}`);
	await expect(page.locator("#root")).not.toBeEmpty();
}

/** True once the popup shows an unlocked vault (the header lock button is only present then). */
export async function expectUnlocked(page: Page) {
	await expect(page.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible();
}

/** Back out to the app's header (Lock, Settings) on an unlocked vault: an entry's screens draw
 * their own (back, its name, Edit), and a popup reopens on its last screen, which can be one. */
export async function toAppHeader(page: Page) {
	const header = page.getByRole("button", { name: "Lock vault", exact: true });
	const back = page.getByRole("button", { name: "Go back", exact: true });
	for (let step = 0; step < 4; step++) {
		await expect(header.or(back).first()).toBeVisible();
		if (await header.isVisible()) return;
		// The screen can move on between the look and the click (a sync landing, a redirect).
		await back.click({ timeout: 5_000 }).catch(() => {});
	}
	await expect(header).toBeVisible();
}

/** The vault's list, from any screen of an unlocked vault: out of an entry's screens, then the
 * header's ring, which goes to the vault from Settings and its pages too. */
export async function toVaultList(page: Page) {
	await toAppHeader(page);
	await page.getByRole("button", { name: "Go to vault", exact: true }).click();
	await expect(page.getByRole("button", { name: /Add New/i })).toBeVisible();
}

/** An entry's row in the list, by the entry's exact name: the button that opens it. The button is
 * named by all it shows (name, badge, username), so it is found by the name's own heading. */
export function entryRow(page: Page, name: string): Locator {
	const exact = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
	return page.locator("[data-row-open]").filter({ has: page.locator("h4", { hasText: exact }) });
}

/** One attachment's own row (its name, size, arrival line and buttons), by the file's name. */
export const attachmentRow = (page: Page, name: string) =>
	page.locator("[data-attachment-row]").filter({ has: page.getByText(name, { exact: true }) });

/** Lock the unlocked popup via its header lock button; resolves on the unlock screen. */
export async function lock(page: Page) {
	await toAppHeader(page);
	await page.getByRole("button", { name: "Lock vault", exact: true }).click();
	await expect(page.getByLabel("Master password", { exact: true })).toBeVisible();
}

/** Lock the way the idle timer does, by firing the background's auto-lock alarm. */
export async function autoLock(context: BrowserContext, page: Page) {
	const [sw] = context.serviceWorkers();
	if (!sw) throw new Error("no extension service worker");
	await sw.evaluate(() => chrome.alarms.create("vault:autolock", { when: Date.now() }));
	await expect(page.getByLabel("Master password", { exact: true })).toBeVisible();
}

/** Unlock the locked popup with the master password. */
export async function unlock(page: Page, password = STRONG_PW) {
	await page.locator('input[type="password"]').first().fill(password);
	await page.getByRole("button", { name: "Unlock Vault" }).click();
	await expectUnlocked(page);
}

/** Lock the popup and land on the vault picker. Locking keeps the vault selected, so it shows
 * that vault's unlock screen; follow "Choose a different vault" to reach the picker. */
export async function lockToPicker(page: Page) {
	await page.getByRole("button", { name: "Lock vault", exact: true }).click();
	const picker = page.getByRole("heading", { name: /Choose a vault/i });
	const switchLink = page.getByRole("button", { name: /Choose a different vault/i });
	await expect(picker.or(switchLink)).toBeVisible();
	if (!(await picker.isVisible())) await switchLink.click();
	await expect(picker).toBeVisible();
}

/** Pick a vault from the picker by its label, unlocking with the password if prompted. */
export async function selectVault(page: Page, name: RegExp, password = STRONG_PW) {
	await page.getByRole("button", { name }).click();
	const lockBtn = page.getByRole("button", { name: "Lock vault", exact: true });
	const pw = page.locator('input[type="password"]').first();
	// The app either opens the vault directly (its VEK is cached) or asks for the password.
	await expect(lockBtn.or(pw)).toBeVisible();
	if (!(await lockBtn.isVisible())) {
		await pw.fill(password);
		await page.getByRole("button", { name: "Unlock Vault" }).click();
	}
	await expectUnlocked(page);
}

/** Add the saved login the autofill specs match against (alice@example.com on example.com),
 * through the unlocked popup's own UI. */
export async function seedExampleLogin(
	popup: Page,
	url = "https://example.com",
	name = "Example Login",
) {
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill(name);
	await popup.getByRole("button", { name: /Add URL/i }).click();
	await popup.getByLabel("Website URL", { exact: true }).fill(url);
	await popup.getByLabel("Username or email", { exact: true }).fill("alice@example.com");
	await popup.getByLabel("Password", { exact: true }).fill("s3cr3t-pw-01");
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await expect(popup.getByText(name)).toBeVisible();
}

/**
 * A new vault holding Example Login, open in the popup. `detached` is the pop-out window, where a
 * file picker survives; the attached popup closes under one.
 */
export async function openExampleLogin(
	context: BrowserContext,
	extensionId: string,
	opts: { detached?: boolean } = {},
): Promise<Page> {
	await createVault(await context.newPage(), extensionId);
	const popup = await context.newPage();
	if (opts.detached) await popup.setViewportSize(POPOUT_SIZE);
	await popup.goto(`${popupUrl(extensionId)}${opts.detached ? "?detached=1" : ""}`);
	await expect(popup.locator("#root")).not.toBeEmpty();
	await seedExampleLogin(popup);
	await popup.getByText("Example Login").click();
	await expect(popup.getByRole("button", { name: "Edit entry" })).toBeVisible();
	return popup;
}

/** Add a login for example.com carrying an authenticator key, through the popup's own UI. */
export async function seedTotpLogin(popup: Page, name: string, key: string) {
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill(name);
	await popup.getByRole("button", { name: /Add URL/i }).click();
	await popup.getByLabel("Website URL", { exact: true }).fill("https://example.com");
	await popup.getByLabel("Username or email", { exact: true }).fill("alice@example.com");
	await popup.getByLabel("Password", { exact: true }).fill("s3cr3t-pw-01");
	await popup.getByLabel("Authenticator key (TOTP)", { exact: true }).fill(key);
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await expect(popup.getByText(name)).toBeVisible();
}

/** Seed one payment card. Cards are offered on any payment form, so it needs no URL. */
export async function seedExampleCard(popup: Page) {
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Credit or debit card/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill("Personal Visa");
	await popup.getByLabel("Cardholder name", { exact: true }).fill("Alice Example");
	await popup.getByLabel("Card number", { exact: true }).fill("4242424242424242");
	await popup.getByLabel("Month (MM)", { exact: true }).fill("04");
	await popup.getByLabel("Year (YY)", { exact: true }).fill("2030");
	await popup.getByLabel("CVV", { exact: true }).fill("123");
	await popup.getByRole("button", { name: /^Save/i }).click();
	await expect(popup.getByText("Personal Visa")).toBeVisible();
}

/** Turn identities on for this install (the identityEntries flag is off until its flip) and reload
 *  the popup so its add menu offers them. */
export async function enableIdentities(popup: Page) {
	await popup.evaluate(() =>
		chrome.storage.local.set({ "dev.flagOverrides": { identityEntries: true } }),
	);
	await popup.reload();
	await expect(popup.locator("#root")).not.toBeEmpty();
}

export interface SeededIdentity {
	name: string;
	first: string;
	last: string;
	email: string;
	street: string;
	city: string;
	region: string;
	postal: string;
	/** ISO 3166-1 alpha-2. */
	country: string;
}

/** Add an identity through the popup's editor, as a person would. */
export async function seedIdentity(popup: Page, who: SeededIdentity) {
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Name, address, phone and email/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill(who.name);
	await popup.getByLabel("First name", { exact: true }).fill(who.first);
	await popup.getByLabel("Last name", { exact: true }).fill(who.last);
	await popup.getByLabel("Email", { exact: true }).fill(who.email);
	await popup.getByLabel("Country or region", { exact: true }).selectOption(who.country);
	await popup.getByLabel("Street address", { exact: true }).fill(who.street);
	await popup.getByLabel("City", { exact: true }).fill(who.city);
	// A list to pick from where the country has one (Canada, the US, Australia), else typed.
	const region = popup.getByLabel(who.country === "US" ? "State" : "Province", { exact: true });
	if ((await region.evaluate((el) => el.tagName)) === "SELECT")
		await region.selectOption({ label: who.region });
	else await region.fill(who.region);
	await popup
		.getByLabel(who.country === "US" ? "ZIP code" : "Postal code", { exact: true })
		.fill(who.postal);
	await popup.getByRole("button", { name: /^Save/i }).click();
	await expect(popup.getByText(who.name, { exact: true }).first()).toBeVisible();
}

/** A second card, so a pick has something to be switched away from (and an order to change). */
export async function seedSecondCard(popup: Page) {
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Credit or debit card/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill("Travel Mastercard");
	await popup.getByLabel("Cardholder name", { exact: true }).fill("Alice Example");
	await popup.getByLabel("Card number", { exact: true }).fill("5555555555554444");
	await popup.getByLabel("Month (MM)", { exact: true }).fill("11");
	await popup.getByLabel("Year (YY)", { exact: true }).fill("2032");
	await popup.getByLabel("CVV", { exact: true }).fill("987");
	await popup.getByRole("button", { name: /^Save/i }).click();
	await expect(popup.getByText("Travel Mastercard")).toBeVisible();
}

type CdpNode = {
	nodeId: number;
	attributes?: string[];
	children?: CdpNode[];
	shadowRoots?: CdpNode[];
};

function findById(node: CdpNode, id: string): CdpNode | undefined {
	const attrs = node.attributes ?? [];
	for (let i = 0; i < attrs.length; i += 2) {
		if (attrs[i] === "id" && attrs[i + 1] === id) return node;
	}
	for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
		const hit = findById(child, id);
		if (hit) return hit;
	}
	return undefined;
}

/**
 * Run `use` on the corner prompt's first node matching `selector` (0 when there is none). The
 * card is a closed shadow root that selectors can't reach, so it is read over CDP, which pierces
 * closed roots.
 */
async function withCornerNode<T>(
	page: Page,
	selector: string,
	use: (cdp: CDPSession, nodeId: number) => Promise<T>,
): Promise<T> {
	return withShadowNode(page, "bramble-corner-prompt", selector, use);
}

/** Run `use` on the first node matching `selector` in the closed shadow root of host `#hostId`. */
async function withShadowNode<T>(
	page: Page,
	hostId: string,
	selector: string,
	use: (cdp: CDPSession, nodeId: number) => Promise<T>,
): Promise<T> {
	const cdp = await page.context().newCDPSession(page);
	try {
		const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
		const shadow = findById(root, hostId)?.shadowRoots?.[0];
		if (!shadow) throw new Error(`#${hostId} is not mounted`);
		const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: shadow.nodeId, selector });
		return await use(cdp, nodeId);
	} finally {
		await cdp.detach();
	}
}

/** The on-screen size of `selector` inside the mark drawn on `field` (a top-frame field). */
export async function markPartSize(
	page: Page,
	field: Locator,
	selector: string,
): Promise<{ width: number; height: number }> {
	const id = await markHostId(field);
	if (!id) throw new Error("the field has no mark");
	return withShadowNode(page, id, selector, async (cdp, nodeId) => {
		if (!nodeId) throw new Error(`the mark has no ${selector}`);
		const { model } = await cdp.send("DOM.getBoxModel", { nodeId });
		return { width: model.width, height: model.height };
	});
}

/** Send a real mouse click to the centre of the corner prompt's `selector`. */
export async function clickCornerElement(page: Page, selector: string) {
	await withCornerNode(page, selector, async (cdp, nodeId) => {
		if (!nodeId) throw new Error(`corner prompt has no ${selector}`);
		// A freshly rendered card can have layout (a box model) before the compositor has a
		// quad for it, and getContentQuads then comes back empty. Retry instead of failing on
		// that first frame.
		let q: number[] | undefined;
		await expect
			.poll(
				async () => {
					const { quads } = await cdp.send("DOM.getContentQuads", { nodeId });
					q = quads[0];
					return !!q;
				},
				{ timeout: 5_000, message: `${selector} has no clickable quad` },
			)
			.toBe(true);
		if (!q) throw new Error(`${selector} is not rendered`);
		await page.mouse.click((q[0]! + q[4]!) / 2, (q[1]! + q[5]!) / 2);
	});
}

/** The text of the corner prompt's `selector` as drawn, generated content included. */
export async function cornerText(page: Page, selector: string): Promise<string> {
	return withCornerNode(page, selector, async (cdp, nodeId) => {
		if (!nodeId) throw new Error(`corner prompt has no ${selector}`);
		const { object } = await cdp.send("DOM.resolveNode", { nodeId });
		const { result } = await cdp.send("Runtime.callFunctionOn", {
			objectId: object.objectId,
			functionDeclaration: `function () {
				const before = (el) => {
					const content = getComputedStyle(el, "::before").content;
					if (content.startsWith("attr(")) return el.getAttribute(content.slice(5, -1).trim()) ?? "";
					if (!content.startsWith('"')) return "";
					return content
						.slice(1, -1)
						.replace(/\\\\([0-9a-fA-F]{1,6}) ?|\\\\(.)/g, (_, hex, ch) =>
							hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : ch,
						);
				};
				const walk = (node) =>
					[...node.childNodes]
						.map((n) => (n.nodeType === 3 ? n.textContent : n.nodeType === 1 ? before(n) + walk(n) : ""))
						.join("");
				return before(this) + walk(this);
			}`,
			returnByValue: true,
		});
		return String(result.value).trim();
	});
}

/** The on-screen box of the corner prompt's `selector`. A card asked about the moment it is
 *  attached may have a layout box but no quads until it first paints, so that is waited out. */
export async function cornerBox(
	page: Page,
	selector: string,
): Promise<{ x: number; y: number; width: number; height: number }> {
	for (let tries = 0; ; tries++) {
		const box = await withCornerNode(page, selector, async (cdp, nodeId) => {
			if (!nodeId) throw new Error(`corner prompt has no ${selector}`);
			const { quads } = await cdp.send("DOM.getContentQuads", { nodeId });
			const q = quads[0];
			return q ? { x: q[0]!, y: q[1]!, width: q[4]! - q[0]!, height: q[5]! - q[1]! } : null;
		});
		if (box) return box;
		if (tries === 20) throw new Error(`${selector} is not rendered`);
		await page.waitForTimeout(50);
	}
}

/** The corner prompt's `selector` as painted: its background and text colours, and whether it is in
 *  the dark scheme. */
export async function cornerColors(
	page: Page,
	selector: string,
): Promise<{ background: string; ink: string; dark: boolean }> {
	return withCornerNode(page, selector, async (cdp, nodeId) => {
		if (!nodeId) throw new Error(`corner prompt has no ${selector}`);
		const { object } = await cdp.send("DOM.resolveNode", { nodeId });
		const { result } = await cdp.send("Runtime.callFunctionOn", {
			objectId: object.objectId,
			functionDeclaration: `function () {
				const cs = getComputedStyle(this);
				return { background: cs.backgroundColor, ink: cs.color, dark: this.classList.contains("tp-dark") };
			}`,
			returnByValue: true,
		});
		return result.value as { background: string; ink: string; dark: boolean };
	});
}

/** The save card's tint: its `.tp-tint-*` class, if any, and the colour its text button draws in. */
export async function cornerTint(page: Page): Promise<{ tint: string | null; ink: string }> {
	return withCornerNode(page, ".tp-card", async (cdp, nodeId) => {
		if (!nodeId) throw new Error("corner prompt has no .tp-card");
		const { object } = await cdp.send("DOM.resolveNode", { nodeId });
		const { result } = await cdp.send("Runtime.callFunctionOn", {
			objectId: object.objectId,
			functionDeclaration: `function () {
				const tint = [...this.classList].find((c) => c.startsWith("tp-tint-")) ?? null;
				const link = this.querySelector(".tp-btn-text");
				return { tint, ink: link ? getComputedStyle(link).color : "" };
			}`,
			returnByValue: true,
		});
		return result.value as { tint: string | null; ink: string };
	});
}

/** What on the corner prompt's card reaches past the card's right edge, by class or tag. */
export async function cornerSpills(page: Page): Promise<string[]> {
	return withCornerNode(page, ".tp-card", async (cdp, nodeId) => {
		if (!nodeId) throw new Error("corner prompt has no card");
		const { object } = await cdp.send("DOM.resolveNode", { nodeId });
		const { result } = await cdp.send("Runtime.callFunctionOn", {
			objectId: object.objectId,
			functionDeclaration: `function () {
				const edge = this.getBoundingClientRect().right;
				return [...this.querySelectorAll("*")]
					.filter((el) => [...el.getClientRects()].some((r) => r.right > edge + 0.5))
					.map((el) => el.getAttribute("class") || el.tagName.toLowerCase());
			}`,
			returnByValue: true,
		});
		return result.value as string[];
	});
}

// The card ignores these clicks in its first 500 ms on screen, and in the 500 ms after the browser
// first sees it fully drawn, since a page could put it under a click already in flight. The
// passkey ones retry instead (actOnPasskeyCard).
const CARD_CONSENT = new Set(["save", "save-new", "update", "save-unlock-first"]);

/** Click a corner-prompt button by its `data-tp-action`. */
export async function clickCornerAction(page: Page, action: string) {
	if (CARD_CONSENT.has(action)) await page.waitForTimeout(1100);
	await clickCornerElement(page, `[data-tp-action="${action}"]`);
}

/** Focus a corner-prompt button and press Enter on it, as a keyboard user would. */
export async function pressCornerAction(page: Page, action: string) {
	await withCornerNode(page, `[data-tp-action="${action}"]`, async (cdp, nodeId) => {
		if (!nodeId) throw new Error(`corner prompt has no ${action}`);
		await cdp.send("DOM.focus", { nodeId });
	});
	await page.keyboard.press("Enter");
}

/** Whether the corner prompt holds a node matching `selector`. */
export async function cornerHas(page: Page, selector: string): Promise<boolean> {
	return withCornerNode(page, selector, async (_cdp, nodeId) => nodeId !== 0);
}

/** The `value` of the corner prompt's `selector`. */
export async function cornerValue(page: Page, selector: string): Promise<string> {
	return withCornerNode(page, selector, async (cdp, nodeId) => {
		if (!nodeId) throw new Error(`corner prompt has no ${selector}`);
		const { object } = await cdp.send("DOM.resolveNode", { nodeId });
		const { result } = await cdp.send("Runtime.callFunctionOn", {
			objectId: object.objectId,
			functionDeclaration: "function () { return this.value; }",
			returnByValue: true,
		});
		return String(result.value);
	});
}

/** Open Settings from an unlocked popup. An entry's screens have a header of their own, without
 * Settings: one reopened on an entry leaves it by Go back, one on its form by Cancel. */
export async function openSettings(page: Page) {
	const settings = page.getByRole("button", { name: "Settings" });
	const out = page
		.getByRole("button", { name: "Go back" })
		.or(page.getByRole("button", { name: "Cancel", exact: true }));
	// A popup that has just opened can still be moving to the screen it reopens on: look again
	// rather than wait on a button that has gone.
	for (let step = 0; step < 4; step++) {
		await expect(settings.or(out).first()).toBeVisible();
		if (await settings.isVisible()) break;
		await out
			.first()
			.click({ timeout: 2_000 })
			.catch(() => {});
	}
	await settings.click();
}

/** From an unlocked popup, open Settings -> Sync -> Devices. */
export async function gotoSync(page: Page) {
	await openSettings(page);
	await page.getByRole("button", { name: "Sync", exact: true }).click();
	await page.getByRole("button", { name: /^Devices/ }).click();
	await expect(page.getByRole("heading", { name: "Devices" })).toBeVisible();
}

/** From an unlocked popup, open Settings -> Sync and one of its pages by its row's name. */
export async function gotoSyncPage(page: Page, name: "Devices" | "Mailbox" | "Desktop app") {
	await openSettings(page);
	await page.getByRole("button", { name: "Sync", exact: true }).click();
	await page.getByRole("button", { name: new RegExp(`^${name}`) }).click();
	await expect(page.getByRole("heading", { name })).toBeVisible();
}

/** From an unlocked popup, open Settings and select the Backups panel. */
export async function gotoBackups(page: Page) {
	await openSettings(page);
	await page.getByRole("button", { name: "Backups", exact: true }).click();
	await expect(page.getByRole("heading", { name: "Cloud backups" })).toBeVisible();
}

/** The background service worker, for reading/writing the extension's storage in a test. */
export async function backgroundWorker(context: BrowserContext): Promise<Worker> {
	let [sw] = context.serviceWorkers();
	if (!sw) sw = await context.waitForEvent("serviceworker");
	return sw;
}

/** Every key in chrome.storage.local (the extension's persisted state). */
export async function localStorageKeys(context: BrowserContext): Promise<string[]> {
	const sw = await backgroundWorker(context);
	return sw.evaluate(async () => Object.keys(await chrome.storage.local.get(null)));
}

/**
 * Attach a CDP virtual authenticator to `page`, so a WebAuthn ceremony completes with no
 * hardware and no human. This is what makes tap-to-unlock testable in CI at all.
 *
 * `hasPrf` is the interesting knob. With it off you get the failure a real user hits by
 * choosing their browser's own passkey store instead of iCloud Keychain: a perfectly good
 * user-verified credential that then declines to produce a secret. That case is awkward to
 * trigger by hand (you have to hope the OS dialog offers the wrong option) and trivial here.
 *
 * `transport: "internal"` emulates a platform authenticator (Touch ID / Windows Hello);
 * "usb" emulates a security key. See docs/security-keys.md.
 */
export async function addVirtualAuthenticator(
	page: Page,
	opts: { hasPrf?: boolean; transport?: "internal" | "usb" } = {},
): Promise<{ authenticatorId: string; cdp: CDPSession; remove: () => Promise<void> }> {
	const { hasPrf = true, transport = "internal" } = opts;
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("WebAuthn.enable");
	const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
		options: {
			protocol: "ctap2",
			ctap2Version: "ctap2_1",
			transport,
			hasResidentKey: true,
			hasUserVerification: true,
			hasPrf,
			// No prompt to click: the authenticator reports presence and verification itself.
			isUserVerified: true,
			automaticPresenceSimulation: true,
		},
	});
	return {
		authenticatorId,
		cdp,
		remove: () => cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }),
	};
}

/** Register a key through the real Settings UI. Requires an unlocked vault on `page`. Adding a key
 * asks for the master password again, typed as `master`; a vault without one skips it. */
export async function addTapToUnlockKey(
	page: Page,
	kind: "This device" | "Security key",
	label?: string,
	master = STRONG_PW,
) {
	await page.getByRole("button", { name: "Settings" }).click();
	await page.getByRole("button", { name: "Security", exact: true }).click();
	await page.getByRole("button", { name: "Add", exact: true }).click();
	const name = page.getByLabel(/Name this key/i);
	await name.waitFor();
	if (label) await name.fill(label);
	const field = page.getByRole("dialog").getByLabel("Master password", { exact: true });
	if (await field.isVisible()) await field.fill(master);
	await page.getByRole("button", { name: kind, exact: true }).click();
}

/**
 * From an unlocked popup, configure an alias provider with a throwaway key.
 *
 * Deliberately never presses "Check key": the key field persists on blur, so this saves a
 * provider without contacting Addy or SimpleLogin. A test that reached a real provider would
 * need a secret in CI, would spend the user's alias allowance on every run, and would fail
 * whenever a third party did.
 */
export async function configureAliasProvider(page: Page, apiKey = "test-key-not-real") {
	await page.getByRole("button", { name: "Settings" }).click();
	await page.getByRole("button", { name: "Aliases", exact: true }).click();
	const key = page.locator('input[type="password"]').first();
	await key.fill(apiKey);
	await key.blur();
	// The Disconnect button only exists once a provider is stored, so it is the tell that the
	// write landed rather than a timeout.
	await expect(page.getByRole("button", { name: "Disconnect" })).toBeVisible();
}

/** Add a login through the real create-entry UI. */
export async function addLogin(page: Page, name: string): Promise<void> {
	await page.getByRole("button", { name: /Add New/i }).click();
	await page
		.getByRole("button", { name: /^Login/ })
		.first()
		.click();
	await page.getByLabel(/^Name$/).fill(name);
	await page.getByLabel(/Username or email/i).fill("octocat@example.com");
	await page
		.getByLabel(/^Password$/)
		.first()
		.fill("hunter2-c0rrect-h0rse");
	await page.getByRole("button", { name: /Save Login/i }).click();
	await expect(page.getByText(name)).toBeVisible();
}

/**
 * Start a ceremony in the page, act on its corner card, and return the page's result. A save card
 * confirms with "passkey-approve"; a sign-in card lists accounts and acts on "passkey-pick".
 */
export async function actOnPasskeyCard<T>(
	page: Page,
	action: "passkey-approve" | "passkey-pick",
	run: () => Promise<T>,
): Promise<T> {
	const result = run();
	const card = page.locator("#bramble-corner-prompt");
	// The card ignores consent clicks in its first moments (anti-clickjacking), so retry until one
	// lands and closes it; a closed card also can't be mistaken for the next ceremony's.
	await expect
		.poll(
			async () => {
				try {
					await clickCornerAction(page, action);
				} catch {
					return false;
				}
				return (await card.count()) === 0;
			},
			{ timeout: 15_000 },
		)
		.toBe(true);
	return result;
}

/** In the popup, open `entry` and download `file` from it. */
export async function downloadAttachment(popup: Page, entry: string, file: string) {
	await popup.getByText(entry, { exact: true }).click();
	const row = popup
		.locator("div")
		.filter({ hasText: file })
		.filter({ has: popup.getByRole("button", { name: "Open attachment" }) })
		.last();
	const downloading = popup.waitForEvent("download");
	await row.getByRole("button", { name: "Open attachment" }).click();
	const saved = readFileSync((await (await downloading).path()) as string);
	await popup
		.getByRole("button", { name: /^(Back|Go back)/i })
		.first()
		.click();
	return saved;
}

/** The id of the drawn mark host pinned over `field`, or "" when it has none. A mark's host takes
 *  its field's box, which is how a test tells one field's mark from another's. */
function markHostId(field: Locator): Promise<string> {
	return field.evaluate((el) => {
		const r = el.getBoundingClientRect();
		const near = (a: number, b: number) => Math.abs(a - b) < 1.5;
		const host = [...document.querySelectorAll<HTMLElement>('div[id^="bmk-"]')].find((h) => {
			if (h.style.display === "none") return false;
			const b = h.getBoundingClientRect();
			return (
				near(b.left, r.left) &&
				near(b.top, r.top) &&
				near(b.width, r.width) &&
				near(b.height, r.height)
			);
		});
		return host?.id ?? "";
	});
}

/** The mark drawn on `field`, once it is there. Its host is in the field's own document. */
export async function markOn(field: Locator, timeout = 10_000): Promise<Locator> {
	await expect.poll(() => markHostId(field), { timeout }).not.toBe("");
	const id = await markHostId(field);
	const handle = await field.elementHandle();
	const frame = await handle?.ownerFrame();
	await handle?.dispose();
	if (!frame) throw new Error("the field has no frame");
	return frame.locator(`#${id}`);
}

/** The marks drawn in `scope`: one per field with something to offer, hidden ones aside. */
export function drawnMarks(scope: Page | Frame): Locator {
	return scope.locator('div[id^="bmk-"]:visible');
}

/** The centre of the in-field mark's first spot on `field`, in the page's viewport. The extension
 *  sizes the mark from the field's height and starts it past what the field reserves at its end
 *  (content/mark.ts); this reads the same computed style. */
export async function markCenter(field: Locator): Promise<{ x: number; y: number }> {
	const box = (await field.boundingBox())!;
	const style = await field.evaluate((el) => {
		const cs = getComputedStyle(el);
		return {
			rtl: cs.direction === "rtl",
			paddingStart: Number.parseFloat(cs.paddingInlineStart) || 0,
			paddingEnd: Number.parseFloat(cs.paddingInlineEnd) || 0,
			backgroundImage: cs.backgroundImage,
			backgroundRepeat: cs.backgroundRepeat,
			backgroundPositionX: cs.backgroundPositionX,
			backgroundSize: cs.backgroundSize,
		};
	});
	const paddingInUse = await field.evaluate(endPaddingInUse);
	const reserved = reservedAtEnd({ ...style, width: box.width, paddingInUse, edgeReveal: false });
	const inset = markBaseInset(box.width, box.height, reserved);
	const { button } = markMetrics(box.height);
	return {
		x: style.rtl ? box.x + inset + button / 2 : box.x + box.width - inset - button / 2,
		y: box.y + box.height / 2,
	};
}
