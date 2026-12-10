import { rmSync } from "node:fs";
import { type BrowserContext, test as base, chromium, type Page } from "@playwright/test";
import { launchPeerBrowser } from "../extension/fixtures";
import { popupUrl, toAppHeader } from "../extension/helpers";

/**
 * Two REAL peers pairing over WebRTC through a real signaling relay.
 *
 * Peer A is the browser extension (its own persistent profile). Peer B is the mobile app —
 * the same Vite SPA that Capacitor wraps, loaded in an ordinary browser context. Both run the
 * shared @core sync transport, so the enrolment handshake, roster exchange and entry merge are
 * the production ones; only the native shell differs.
 *
 * This is the gap `e2e/README.md` called out: "A full two-device sync test (two contexts pairing
 * over WebRTC + a local relay) is a further step."
 *
 * What it does NOT cover: mobile's native layer. In a desktop browser Capacitor falls back to
 * the WASM crypto core and the web implementations of Filesystem/Preferences, not uniffi and the
 * Android ones. For that, see e2e/android (CDP over adb).
 */

/** Local signaling relay, started by playwright.sync.config.ts. */
export const RELAY_URL = process.env.SYNC_RELAY_URL ?? "ws://localhost:7400";
/** The mobile SPA dev server, also started by the config. */
const MOBILE_URL = process.env.MOBILE_APP_URL ?? "http://localhost:5199";
/** The phone build at a phone's size: wider, it shows the vault's two panes, with no Back from an
 * entry. */
export const PHONE_SIZE = { width: 390, height: 844 };

/** Event bytes the local relay has forwarded so far (RELAY_STATS, set by the sync config). */
export async function relayedBytes(): Promise<number> {
	const res = await fetch(RELAY_URL.replace(/^ws/, "http").replace(/\/?$/, "/stats"));
	const stats = (await res.json().catch(() => null)) as { eventBytes?: number } | null;
	if (typeof stats?.eventBytes !== "number") {
		throw new Error(
			"the relay on 7400 serves no /stats: stop it and let the sync config start one with RELAY_STATS=1",
		);
	}
	return stats.eventBytes;
}

/** Master password shared by both peers' vaults (the joiner must prove the same one). */
export const PW = "Zx9-mQ2-vLp7-wK4-tR8";

export interface Peer {
	context: BrowserContext;
	page: Page;
	/** Only the extension peer has one. */
	extensionId?: string;
}

/**
 * The mobile app in a plain browser context.
 *
 * Deliberately NOT seeded with the relay. Seeding storage here looks right and does nothing: the
 * joiner takes the relay from the pairing code (`PairingCodeSchema.relay`), and creating a vault
 * would wipe the key anyway (see launchExtensionPeer).
 */
async function launchMobilePeer(): Promise<Peer> {
	const browser = await chromium.launch();
	const context = await browser.newContext({ viewport: PHONE_SIZE });
	const page = await context.newPage();
	await page.goto(MOBILE_URL, { waitUntil: "domcontentloaded" });
	await page.locator("#root").waitFor();
	return { context, page };
}

/**
 * The extension in its own profile.
 *
 * Also not seeded with the relay, for a reason worth knowing: creating the FIRST vault calls
 * resetSyncState(), which removes `sync.relay` along with the rest of the sync identity. Anything
 * written before that is silently discarded and the app falls back to the hosted relay. The spec
 * therefore sets it through the Advanced panel once the vault exists.
 */
async function launchExtensionPeer(): Promise<Peer & { profileDir: string }> {
	const { context, extensionId, profileDir } = await launchPeerBrowser();
	const page = await context.newPage();
	await page.goto(`chrome-extension://${extensionId}/options.html`);
	await page.locator("#root").waitFor();
	return { context, page, extensionId, profileDir };
}

/** One extension peer for the life of a test, in a profile of its own. */
async function useExtensionPeer(use: (peer: Peer & { extensionId: string }) => Promise<void>) {
	const peer = await launchExtensionPeer();
	await use(peer as Peer & { extensionId: string });
	await peer.context.close();
	rmSync(peer.profileDir, { recursive: true, force: true });
}

export const test = base.extend<{
	ext: Peer & { extensionId: string };
	/** A second browser, for the tests that pair two extensions rather than one and a phone. */
	ext2: Peer & { extensionId: string };
	mobile: Peer;
}>({
	// biome-ignore lint/correctness/noEmptyPattern: Playwright requires the fixtures destructuring param.
	ext: async ({}, use) => useExtensionPeer(use),
	// biome-ignore lint/correctness/noEmptyPattern: Playwright requires the fixtures destructuring param.
	ext2: async ({}, use) => useExtensionPeer(use),
	// biome-ignore lint/correctness/noEmptyPattern: Playwright requires the fixtures destructuring param.
	mobile: async ({}, use) => {
		const peer = await launchMobilePeer();
		await use(peer);
		await peer.context.browser()?.close();
	},
});

export const expect = test.expect;

/** Bring the mobile app back after its page closed: the same browser profile, so the same vault. */
export async function reopenMobile(peer: Peer): Promise<void> {
	peer.page = await peer.context.newPage();
	await peer.page.goto(MOBILE_URL, { waitUntil: "domcontentloaded" });
	await peer.page.locator("#root").waitFor();
}

// --- shared UI drivers (the two peers render the same @core screens) ---

/** Reload a peer's page with no RTCPeerConnection, as Firefox's extension contexts have none:
 * the mesh then reaches it only through the relay, which entries may use and files may not. */
export async function withoutWebRTC(page: Page): Promise<void> {
	await page.addInitScript(() => {
		delete (window as unknown as Record<string, unknown>).RTCPeerConnection;
	});
	await page.reload({ waitUntil: "domcontentloaded" });
	await page.locator("#root").waitFor();
}

/** Create the first vault on a peer, through the setup flow. */
export async function createVault(page: Page, password = PW): Promise<void> {
	const start = page.getByRole("button", { name: /Create your vault/i });
	if (await start.isVisible().catch(() => false)) await start.click();
	const pw = page.locator('input[type="password"]');
	await pw.nth(0).fill(password);
	await pw.nth(1).fill(password);
	await page.getByRole("button", { name: "Create vault" }).click();
	await page.getByRole("button", { name: /I've saved it/i }).click();
}

/** Open Settings -> Sync -> Devices on an unlocked peer. Released builds show Device sync on the
 * Sync tab itself; this one lists the tab's parts, each a page. */
export async function gotoSync(page: Page): Promise<void> {
	await toAppHeader(page);
	await page.getByRole("button", { name: "Settings" }).click();
	await page.getByRole("button", { name: "Sync", exact: true }).click();
	await openDevicesPage(page);
}

/** The Devices page's rows, one per device in the group: each has its own menu. */
export const deviceRows = (page: Page) => page.getByRole("button", { name: /^Options for / });

/** On the Devices page: paired, with `devices` in the group (this one included). */
export async function expectPaired(page: Page, devices: number, timeout = 90_000): Promise<void> {
	await expect(page.getByText(/^Synced( |$)/)).toBeVisible({ timeout });
	await expect(deviceRows(page)).toHaveCount(devices, { timeout });
}

/** The Devices page's Advanced (the relays, the sync log, Pair again), opened if it is closed. */
export async function openAdvanced(page: Page): Promise<void> {
	const advanced = page.getByRole("button", { name: "Advanced" }).first();
	if ((await advanced.getAttribute("aria-expanded")) !== "true") await advanced.click();
}

/** From the Sync tab, the Devices page (this build), or the tab as it is (released builds). */
export async function openDevicesPage(page: Page): Promise<void> {
	const row = page.getByRole("button", { name: /^Devices/ });
	const heading = page.getByRole("heading", { name: /^(Devices|Device sync)$/i });
	await expect(row.or(heading).first()).toBeVisible();
	if (await row.isVisible()) await row.click();
	await expect(heading).toBeVisible();
}

/** The relay the sync config starts. Checked against the code itself, so pointing the suite at
 * another relay fails it rather than quietly exercising that one (see e2e/README.md). */
const LOCAL_RELAY_HOST = "localhost:7400";

/**
 * Point this peer's sync at the local relay, via the Advanced panel a user would use. After the
 * vault exists: creating the first one resets the relay (see launchExtensionPeer).
 */
export async function useLocalRelay(page: Page): Promise<void> {
	// The Devices page's (released builds: Device sync's, which comes before the Mailbox card's).
	await page
		.getByRole("button", { name: /Advanced/i })
		.first()
		.click();
	await page.getByLabel(/Nostr relay URL/i).fill(RELAY_URL);
	// The ICE endpoint derives from the relay; blank it so nothing reaches for the hosted one.
	await page.getByLabel(/TURN \/ ICE servers URL/i).fill("");
}

/** The pairing code an inviter shows: a textarea in this build, an input in released ones. */
export function pairingCodeField(page: Page) {
	return page.locator('textarea[readonly], input[readonly][value^="bramble-pair-"]');
}

/** The short code an inviter shows under the QR, when it has one. */
export const shortCodeField = (page: Page) => page.getByRole("textbox", { name: "Short code" });

/**
 * The full pairing code on an open invite. This build keeps it behind "Show full code" when a
 * short code is shown; released ones show it outright.
 */
export async function fullCode(page: Page): Promise<string> {
	const field = pairingCodeField(page);
	const show = page.getByRole("button", { name: /Show full code/i });
	await expect(field.or(show).first()).toBeVisible();
	if ((await show.isVisible()) && (await show.getAttribute("aria-expanded")) !== "true") {
		await show.click();
	}
	await expect(field).toBeVisible();
	return field.inputValue();
}

/** Open an invite from the Sync panel. Re-auth included: adding a device is authorised by the
 * master password, not just an unlocked session. */
async function openInvite(page: Page): Promise<void> {
	await page
		.getByRole("button", { name: /^Add a device$/i })
		.last()
		.click();
	await page.locator('input[type="password"]').first().fill(PW);
	await page.getByRole("button", { name: "Continue", exact: true }).click();
}

/**
 * Run the inviter flow and return the full pairing code.
 *
 * Only the inviter needs the relay configured, because the code carries it, so the code is
 * decoded and must name the local relay. Otherwise a spec would be silently exercising
 * production infrastructure.
 */
export async function invite(page: Page): Promise<string> {
	await openInvite(page);
	const code = await fullCode(page);
	expect(code).toMatch(/^bramble-pair-1\./);
	const { relay } = JSON.parse(
		Buffer.from(code.replace("bramble-pair-1.", ""), "base64").toString("utf8"),
	) as { relay: string };
	expect(relay, "the pairing code must name the local relay").toContain(LOCAL_RELAY_HOST);
	return code;
}

/** Run the inviter flow and return the short code, which must name the local relay after @. */
export async function inviteShort(page: Page): Promise<string> {
	await openInvite(page);
	const field = shortCodeField(page);
	await expect(field).toBeVisible();
	const code = await field.inputValue();
	expect(code).toMatch(/^\d{4}-\d{4}-\d{4}-\d{4} @ /);
	expect(code, "the short code must name the local relay").toContain(LOCAL_RELAY_HOST);
	return code;
}

/** Enter a pairing code on a joiner already on the join form, taking the paste path where a
 * camera scanner is offered first. */
export async function enterCode(joiner: Page, code: string): Promise<void> {
	// This build's join card or a released one's ("Paste code instead"): mixed-versions drives both.
	const paste = joiner.getByRole("button", { name: /^(Enter|Paste) code instead$/i });
	const field = joiner.getByPlaceholder(
		/^(Type the 16-digit code|Paste the code from your other)/i,
	);
	await expect(paste.or(field).first()).toBeVisible();
	if (await paste.isVisible()) await paste.click();
	await field.fill(code);
	await joiner.getByLabel(/Master password/i).fill(PW);
	await joiner.getByRole("button", { name: /Join vault/i }).click();
}

/** Add a login through the vault list's Add New. */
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

/** Comfortably above one 4-second sync tick plus a merge, far below the 10-minute backstop. */
export const EDIT_WITHIN_MS = 15_000;

/** Add a login on `from` and time how long `to` takes to show it. See edit-latency.spec.ts. */
export async function timeEdit(from: Page, to: Page, label: string): Promise<number> {
	const name = `${label} ${Date.now().toString(36)}`;
	await addLogin(from, name);
	const saved = Date.now();
	await expect(to.getByText(name)).toBeVisible({ timeout: EDIT_WITHIN_MS });
	const ms = Date.now() - saved;
	console.log(`[e2e] ${label}: ${ms} ms`);
	return ms;
}

/**
 * A vault on the extension, an invite over the local relay, and `phone` joined to it. Returns the
 * extension's detached popup on its vault list, opened before the other page goes to Sync: a new
 * popup restores the last route.
 */
export async function pairWithPhone(
	ext: Pick<Peer, "context" | "page"> & { extensionId: string },
	phone: Peer,
): Promise<Page> {
	await createVault(ext.page);
	const popup = await ext.context.newPage();
	await popup.goto(`${popupUrl(ext.extensionId)}?detached=1`);
	await expect(popup.getByRole("button", { name: /Add New/i })).toBeVisible();
	await ext.page.goto(popupUrl(ext.extensionId));
	await gotoSync(ext.page);
	await useLocalRelay(ext.page);
	const code = await invite(ext.page);
	await phone.page.getByRole("button", { name: /Create your vault/i }).click();
	await phone.page.getByRole("button", { name: /Join a device/i }).click();
	await enterCode(phone.page, code);
	await expect(ext.page.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
	await ext.page.getByRole("button", { name: /They match, approve/i }).click();
	await expect(phone.page.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
		timeout: 90_000,
	});
	return popup;
}
