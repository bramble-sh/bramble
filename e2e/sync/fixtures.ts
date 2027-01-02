import { rmSync } from "node:fs";
import {
	type BrowserContext,
	test as base,
	chromium,
	type Page,
	type TestInfo,
	type Worker,
} from "@playwright/test";
import { BLOB_TICK_MS, REBROADCAST_MS } from "../../packages/core/src/sync/transport/sync-timing";
import { launchPeerBrowser } from "../extension/fixtures";
import { popupUrl, savedToList, toAppHeader } from "../extension/helpers";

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

/** How many other sockets the relay passed event `id` to; null until it has seen it. */
export async function relayFanout(id: string): Promise<number | null> {
	const url = `${RELAY_URL.replace(/^ws/, "http").replace(/\/?$/, "/stats")}?event=${id}`;
	const stats = (await (await fetch(url)).json()) as { fanout?: number | null };
	return stats.fanout ?? null;
}

/** One message the phone sent or got: over the data channel to another device, or as a frame on
 *  the relay's socket. `id` is the event's, for an event it published. */
interface WireFrame {
	via: "dc" | "ws";
	dir: ">" | "<";
	bytes: number;
	head: string;
	id?: string;
}

/** Records the phone's sync traffic from before its page loads, in `window.__wire`. */
function recordWire(context: BrowserContext): Promise<void> {
	return context.addInitScript(() => {
		const wire: WireFrame[] = [];
		(window as unknown as { __wire: WireFrame[] }).__wire = wire;
		const size = (d: unknown) =>
			typeof d === "string"
				? d.length
				: d instanceof ArrayBuffer
					? d.byteLength
					: ArrayBuffer.isView(d)
						? d.byteLength
						: d instanceof Blob
							? d.size
							: 0;
		const note = (via: WireFrame["via"], dir: WireFrame["dir"], d: unknown) => {
			const head = typeof d === "string" ? d.slice(0, 12) : "";
			const frame: WireFrame = { via, dir, bytes: size(d), head };
			if (via === "ws" && dir === ">" && head.startsWith('["EVENT"')) {
				try {
					frame.id = JSON.parse(d as string)[1].id;
				} catch {}
			}
			wire.push(frame);
		};
		const dcSend = RTCDataChannel.prototype.send;
		RTCDataChannel.prototype.send = function (this: RTCDataChannel, d: never) {
			note("dc", ">", d);
			return dcSend.call(this, d);
		};
		const hear = (ch: RTCDataChannel) =>
			ch.addEventListener("message", (e) => note("dc", "<", e.data));
		const Peer = window.RTCPeerConnection;
		if (Peer) {
			const open = Peer.prototype.createDataChannel;
			Peer.prototype.createDataChannel = function (this: RTCPeerConnection, ...a: never[]) {
				const ch = open.apply(this, a);
				hear(ch);
				return ch;
			};
			const Heard = function (this: unknown, ...a: never[]) {
				const pc = new Peer(...a);
				pc.addEventListener("datachannel", (e) => hear(e.channel));
				return pc;
			} as unknown as typeof RTCPeerConnection;
			Heard.prototype = Peer.prototype;
			Object.setPrototypeOf(Heard, Peer);
			window.RTCPeerConnection = Heard;
		}
		const wsSend = WebSocket.prototype.send;
		WebSocket.prototype.send = function (this: WebSocket, d: never) {
			note("ws", ">", d);
			return wsSend.call(this, d);
		};
		const Socket = window.WebSocket;
		const Heard = function (this: unknown, ...a: never[]) {
			const ws = new Socket(...a);
			ws.addEventListener("message", (e) => note("ws", "<", e.data));
			return ws;
		} as unknown as typeof WebSocket;
		Heard.prototype = Socket.prototype;
		Object.setPrototypeOf(Heard, Socket);
		window.WebSocket = Heard;
	});
}

/** How far the phone's recorded traffic has got: pass it to the waits below as their start. */
export function wireMark(page: Page): Promise<number> {
	return page.evaluate(() => (window as unknown as { __wire: unknown[] }).__wire.length);
}

/** The phone's traffic since `mark`. */
function wireSince(page: Page, mark: number): Promise<WireFrame[]> {
	return page.evaluate(
		(from) => (window as unknown as { __wire: WireFrame[] }).__wire.slice(from),
		mark,
	);
}

const isEvent = (f: WireFrame) => f.via === "dc" || f.head.startsWith('["EVENT"');
/** A message carries something (an envelope, a receipt) when it is over 32 bytes on the data
 *  channel, or a relay event over 1,500. A heartbeat is 24 bytes there, or a relay event of ~690. */
const isNews = (f: WireFrame) => isEvent(f) && f.bytes > (f.via === "dc" ? 32 : 1500);
const isBeat = (f: WireFrame) => isEvent(f) && !isNews(f);

/** Resolves once the phone and the device it syncs with have nothing left to tell each other.
 *  A device sends a heartbeat only when its envelope for the other hasn't changed, so two each way
 *  since the last message that carried something (the first may be a receipt) means both are
 *  done. */
export async function syncSettled(page: Page, mark = 0): Promise<void> {
	await expect
		.poll(
			async () => {
				const wire = await wireSince(page, mark);
				const after = wire.slice(wire.findLastIndex(isNews) + 1).filter(isBeat);
				return (
					after.filter((f) => f.dir === ">").length >= 2 &&
					after.filter((f) => f.dir === "<").length >= 2
				);
			},
			{ timeout: 60_000, message: "the phone and its peer never settled into heartbeats" },
		)
		.toBe(true);
}

/** Resolves once the phone has sent something since `mark`: its envelope for a change it made. */
export async function phoneSentNews(page: Page, mark: number): Promise<void> {
	await expect
		.poll(async () => (await wireSince(page, mark)).some((f) => f.dir === ">" && isNews(f)), {
			timeout: 30_000,
			message: "the phone never sent its change",
		})
		.toBe(true);
}

/** Resolves once `ticks` of the phone's sync clock have passed since `mark`, counted by the
 *  heartbeats it sent: the app's time, not the test's. */
export async function phoneTicks(page: Page, mark: number, ticks: number): Promise<void> {
	await expect
		.poll(
			async () => (await wireSince(page, mark)).filter((f) => f.dir === ">" && isBeat(f)).length,
			{ timeout: ticks * REBROADCAST_MS * 3, message: `the phone never ticked ${ticks} times` },
		)
		.toBeGreaterThanOrEqual(ticks);
}

/** The ids of the events the phone has published to the relay since `mark`. */
export async function phoneEvents(page: Page, mark: number): Promise<string[]> {
	return (await wireSince(page, mark)).flatMap((f) => (f.dir === ">" && f.id ? [f.id] : []));
}

/** Roster-sync ticks in one blob-sync tick: a file announcement or pull rides each of these. */
export const TICKS_PER_BLOB_TICK = Math.ceil(BLOB_TICK_MS / REBROADCAST_MS);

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
	await recordWire(context);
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

type ExtensionPeer = Peer & { extensionId: string; profileDir: string };

/** The extension's own sync log, as its service worker prints it, timed from now. */
function recordSyncLog(context: BrowserContext): string[] {
	const start = Date.now();
	const lines: string[] = [];
	const listen = (worker: Worker) =>
		worker.on("console", (m) => {
			const text = m.text();
			if (!text.startsWith("[bramble:sync]")) return;
			lines.push(`${((Date.now() - start) / 1000).toFixed(1)}s ${text.slice(15)}`);
		});
	for (const worker of context.serviceWorkers()) listen(worker);
	context.on("serviceworker", listen);
	return lines;
}

/** One extension peer for the life of a test, in a profile of its own. Its sync log is printed when
 * the test fails, or passed only after a direct connection stalled and gave up. */
async function useExtensionPeer(use: (peer: ExtensionPeer) => Promise<void>, info: TestInfo) {
	const peer = await launchExtensionPeer();
	const log = recordSyncLog(peer.context);
	await use(peer as ExtensionPeer);
	if (info.status !== info.expectedStatus || log.some((l) => l.includes("giving up"))) {
		console.log(`[e2e] the browser's sync log, "${info.title}":\n  ${log.join("\n  ")}`);
	}
	await peer.context.close();
	rmSync(peer.profileDir, { recursive: true, force: true });
}

export const test = base.extend<{
	ext: ExtensionPeer;
	/** A second browser, for the tests that pair two extensions rather than one and a phone. */
	ext2: ExtensionPeer;
	mobile: Peer;
}>({
	// biome-ignore lint/correctness/noEmptyPattern: Playwright requires the fixtures destructuring param.
	ext: async ({}, use, info) => useExtensionPeer(use, info),
	// biome-ignore lint/correctness/noEmptyPattern: Playwright requires the fixtures destructuring param.
	ext2: async ({}, use, info) => useExtensionPeer(use, info),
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

/** Create the first vault on a peer: from the welcome screen, from Add a vault's choices, or on the
 * create form, which is where a released build's setup tab opens. */
export async function createVault(page: Page, password = PW): Promise<void> {
	const start = page.getByRole("button", { name: "Add a vault", exact: true });
	const choice = page.getByRole("button", { name: /^Create a new vault/ });
	const pw = page.locator('input[type="password"]');
	await expect(start.or(choice).or(pw.first()).first()).toBeVisible();
	if (await start.isVisible()) await start.click();
	await expect(choice.or(pw.first()).first()).toBeVisible();
	if (await choice.isVisible()) await choice.click();
	await pw.nth(0).fill(password);
	await pw.nth(1).fill(password);
	await page.getByRole("button", { name: "Create vault" }).click();
	await page.getByRole("button", { name: /I've saved it/i }).click();
}

/** The question on the inviting device once a device joins, in this build's words and in the ones
 * released builds use. */
export const APPROVE_QUESTION = /Does the other device show these\?|Is this your device\?/i;
export const APPROVE = /^(Yes, approve|They match, approve)$/i;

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

const HOSTED_HOST = "relay.bramble.sh";
export const HOSTED_RELAY = `wss://${HOSTED_HOST}`;

/**
 * Answer for the hosted relay from the local one, so a device can be seen going to the hosted
 * address and still reach its peer, without a byte reaching production. Covers the ICE endpoint
 * too, which derives from the relay. Reloads, because Playwright only swaps WebSocket when a page
 * loads, so call it before anything else. Returns how many sockets asked for the hosted address.
 */
export async function answerForHostedRelay(peer: Peer): Promise<() => number> {
	let sockets = 0;
	await peer.context.route(`https://${HOSTED_HOST}/**`, (route) =>
		route.fulfill({
			json: { iceServers: [] },
			headers: { "Access-Control-Allow-Origin": "*" },
		}),
	);
	await peer.context.routeWebSocket(new RegExp(`^${HOSTED_RELAY}/?$`), (app) => {
		sockets++;
		const local = new WebSocket(RELAY_URL);
		const early: (string | Buffer)[] = [];
		local.onopen = () => {
			for (const message of early.splice(0)) local.send(message);
		};
		local.onmessage = (e) => app.send(e.data as string);
		local.onclose = () => void app.close().catch(() => {});
		app.onMessage((message) => {
			if (local.readyState === WebSocket.OPEN) local.send(message);
			else early.push(message);
		});
		app.onClose(() => local.close());
	});
	await peer.page.reload({ waitUntil: "domcontentloaded" });
	await peer.page.locator("#root").waitFor();
	return () => sockets;
}

/** The full pairing code as a field: in this build only once there is no short code. A textarea
 * here, an input in some released builds. */
export function pairingCodeField(page: Page) {
	return page.locator('textarea[readonly], input[readonly][value^="bramble-pair-"]');
}

/** The short code an inviter shows, when it has one: on the Computer tab, or under the QR in a
 * released build. */
export const shortCodeField = (page: Page) => page.getByRole("textbox", { name: "Short code" });

const computerTab = (page: Page) => page.getByRole("button", { name: "Computer", exact: true });

/**
 * The full pairing code on an open invite. This build has it under Need help? on the Computer tab
 * while there is a short code, as a button that copies it. Released ones show it in a field, some
 * behind "Show full code".
 */
export async function fullCode(page: Page): Promise<string> {
	const field = pairingCodeField(page);
	const show = page.getByRole("button", { name: /Show full code/i });
	await expect(computerTab(page).or(field).or(show).first()).toBeVisible();
	if (await computerTab(page).isVisible()) {
		await computerTab(page).click();
		await expect(shortCodeField(page).or(field)).toBeVisible();
		if (await shortCodeField(page).isVisible()) return copiedFullCode(page);
	} else if ((await show.isVisible()) && (await show.getAttribute("aria-expanded")) !== "true") {
		await show.click();
	}
	await expect(field).toBeVisible();
	return field.inputValue();
}

/** What Copy full code copies, caught before it reaches this computer's clipboard. */
async function copiedFullCode(page: Page): Promise<string> {
	const help = page.getByRole("button", { name: "Need help?" });
	if ((await help.getAttribute("aria-expanded")) !== "true") await help.click();
	await page.evaluate(() => {
		const w = window as unknown as { __copied?: string };
		delete w.__copied;
		Object.defineProperty(navigator.clipboard, "writeText", {
			configurable: true,
			value: async (text: string) => {
				w.__copied = text;
			},
		});
	});
	await page.getByRole("button", { name: "Copy full code" }).click();
	const copied = () =>
		page.evaluate(() => (window as unknown as { __copied?: string }).__copied ?? "");
	await expect.poll(copied).not.toBe("");
	const code = await copied();
	await page.evaluate(() => Reflect.deleteProperty(navigator.clipboard, "writeText"));
	return code;
}

/** Open an invite from the Sync panel. Re-auth included: adding a device is authorised by the
 * master password, not just an unlocked session. */
export async function openInvite(page: Page): Promise<void> {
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
	await computerTab(page).click();
	const field = shortCodeField(page);
	await expect(field).toBeVisible();
	const code = (await field.textContent()) ?? "";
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
	await savedToList(page);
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
	await phone.page.getByRole("button", { name: "Add a vault", exact: true }).click();
	await phone.page.getByRole("button", { name: /Join a device/i }).click();
	await enterCode(phone.page, code);
	await expect(ext.page.getByText(APPROVE_QUESTION)).toBeVisible({ timeout: 90_000 });
	await ext.page.getByRole("button", { name: APPROVE }).click();
	await expect(phone.page.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
		timeout: 90_000,
	});
	return popup;
}
