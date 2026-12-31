import { describe, expect, it, vi } from "vitest";
import { loadBackground, pageSender, TEST_VEK_KEY } from "../test/test-harness";

// The desktop app pushes the one-time code as of the fill. An older app pushed the authenticator
// KEY instead; filling that verbatim would type the seed into the page's one-time-code field: the
// wrong value, and the one secret a page must never see. So from a key the code is computed on
// this side, exactly as it is for a local fill.

const h = vi.hoisted(() => ({
	/** The handler the autofill side registers for a fill the app pushes. */
	onFill: null as null | ((fill: Record<string, unknown>) => void),
	session: vi.fn(async () => "open"),
	pick: vi.fn(async () => true),
	lock: vi.fn(async () => true),
}));

// Only this seam is under test. Reaching the handler through a real native port would re-test
// the link's routing, which desktop-link.test.ts already covers.
vi.mock("./desktop-link", () => ({
	lockDesktopSession: h.lock,
	onDesktopFillRequest: (handler: (fill: Record<string, unknown>) => void) => {
		h.onFill = handler;
	},
	linkIsHeld: () => true,
	desktopPickSession: h.session,
	pickFromOpenDesktop: h.pick,
	reportActiveTab: async () => {},
	openDesktopLink: async () => false,
	openSyncLink: async () => false,
	closeSyncLink: async () => {},
	openBlobLink: () => {},
	closeBlobLink: () => {},
	sendSyncFrame: async () => false,
	sendBlobFrame: async () => false,
	blobLinkUp: () => false,
	desktopSyncKey: async () => null,
	setEnrollFrameSink: () => {},
}));

describe("locking with only a desktop approval", () => {
	it("ends access on the lock shortcut and a screen lock, even with no browser keys", async () => {
		const bg = await loadBackground();
		h.lock.mockClear();
		bg.fireCommand("lock-vault");
		await bg.flush();
		expect(h.lock).toHaveBeenCalledOnce();
		bg.fireIdle("idle");
		await bg.flush();
		expect(h.lock).toHaveBeenCalledOnce();
		bg.fireIdle("locked");
		await bg.flush();
		expect(h.lock).toHaveBeenCalledTimes(2);
	});
	it("respects the screen-lock preference", async () => {
		const bg = await loadBackground({ localSeed: { "pref.lockOnScreenLock": false } });
		h.lock.mockClear();
		bg.fireIdle("locked");
		await bg.flush();
		expect(h.lock).not.toHaveBeenCalled();
	});
});

describe("Quick Access from a locked field", () => {
	const query = { type: "AUTOFILL_QUERY", hasLogin: true };
	const pick = { type: "AUTOFILL_DESKTOP_PICK" };
	const page = pageSender("example.com", 11);
	page.id = "testext";
	page.tab.active = true;

	it("offers the same action on every site and only asks for a pick after a click", async () => {
		const bg = await loadBackground();
		const result = await bg.send(query, page);
		expect(result.resp.data).toMatchObject({
			locked: true,
			desktopPick: true,
			logins: [],
			cards: [],
			otps: [],
		});
		expect(result.resp.data.vaults).toBeUndefined();
		expect(h.pick).not.toHaveBeenCalled();
		expect((await bg.send(pick, page)).resp).toEqual({ ok: true });
		expect(h.pick).toHaveBeenCalledWith(11, page.url, expect.any(Function));
	});

	it("does not offer an unlock prompt from an approved but closed desktop", async () => {
		const bg = await loadBackground();
		h.session.mockResolvedValueOnce("approved");
		expect((await bg.send(query, page)).resp.data.desktopPick).toBeUndefined();
	});

	it("refuses other frames, stale URLs and requests that supply their own target", async () => {
		const bg = await loadBackground();
		h.pick.mockClear();
		const http = "http://example.com/login";
		for (const sender of [
			{ ...page, frameId: 1 },
			{ ...page, id: "another-extension" },
			{ ...page, url: `${page.url}?different` },
			{ ...page, origin: "https://other.test" },
			{ ...page, tab: { ...page.tab, active: false } },
			{ ...page, origin: "http://example.com", url: http, tab: { ...page.tab, url: http } },
		]) {
			expect((await bg.send(query, sender)).resp.data?.desktopPick).toBeUndefined();
			expect((await bg.send(pick, sender)).resp.ok).toBe(false);
		}
		expect((await bg.send({ ...pick, url: page.url }, page)).resp.ok).toBe(false);
		expect(h.pick).not.toHaveBeenCalled();
	});

	it("honours the autofill switch and the browser's own unlocked vault", async () => {
		h.pick.mockClear();
		for (const options of [
			{ localSeed: { "pref.autofillEnabled": false } },
			{ sessionSeed: { [TEST_VEK_KEY]: "SEED" } },
		]) {
			const bg = await loadBackground(options);
			expect((await bg.send(query, page)).resp.data?.desktopPick).toBeUndefined();
			expect((await bg.send(pick, page)).resp.ok).toBe(false);
		}
		expect(h.pick).not.toHaveBeenCalled();
	});
});

/** RFC 6238's SHA1 secret, whose 6-digit code at T=59s is a published vector. */
const SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CODE_AT_59S = "287082";

/** Push one fill from the app and return the payload the page was sent. */
async function fillFromApp(
	totpKey: string | null,
	totpCode?: string,
	target?: { tabId: number; url: string },
): Promise<Record<string, unknown> | undefined> {
	const bg = await loadBackground({ openTabs: [{ id: 11, url: "https://example.com/login" }] });
	expect(h.onFill).toBeTypeOf("function");
	// Pinned so the assertion is a fixed vector rather than whatever the clock says.
	const clock = vi.spyOn(Date, "now").mockReturnValue(59_000);
	h.onFill?.({ username: "octocat", password: "hunter2", totpKey, totpCode, target });
	await bg.flush();
	clock.mockRestore();
	const sent = bg.state.tabMessages.find((m) => m.message.type === "DESKTOP_FILL");
	return sent?.message.payload as Record<string, unknown> | undefined;
}

describe("a fill pushed by the desktop app", () => {
	it("drops the pick if the connection changed while looking up the active tab", async () => {
		const bg = await loadBackground({ openTabs: [{ id: 11, url: "https://example.com/login" }] });
		let current = true;
		h.onFill?.({ username: "octocat", password: "example", isCurrent: () => current });
		current = false;
		await bg.flush();
		expect(bg.state.tabMessages.some((m) => m.message.type === "DESKTOP_FILL")).toBe(false);
	});

	it("checks both the requesting tab and the full URL before delivering a pick", async () => {
		const url = "https://example.com/login";
		expect(await fillFromApp(null, undefined, { tabId: 12, url })).toBeUndefined();
		expect(await fillFromApp(null, undefined, { tabId: 11, url: `${url}?next` })).toBeUndefined();
		expect(await fillFromApp(null, undefined, { tabId: 11, url })).toMatchObject({
			username: "octocat",
		});
	});

	it("fills the code the app sends", async () => {
		const payload = await fillFromApp(null, "123456");
		expect(payload).toEqual({ username: "octocat", password: "hunter2", totp: "123456" });
	});

	it("fills the live code for an older app's otpauth key, and never the key", async () => {
		const payload = await fillFromApp(
			`otpauth://totp/Example:octocat?secret=${SEED}&issuer=Example`,
		);
		expect(payload).toEqual({ username: "octocat", password: "hunter2", totp: CODE_AT_59S });
		expect(JSON.stringify(payload)).not.toContain(SEED);
	});

	it("fills the live code for a bare base32 seed", async () => {
		// The index carries whichever form the entry was saved with; both are keys, not codes.
		const payload = await fillFromApp(SEED);
		expect(payload?.totp).toBe(CODE_AT_59S);
	});

	it("drops a key it cannot parse rather than filling it", async () => {
		const payload = await fillFromApp("not a key!!");
		expect(payload?.totp).toBeUndefined();
		expect(JSON.stringify(payload)).not.toContain("not a key");
	});

	it("fills a login with no authenticator key at all", async () => {
		const payload = await fillFromApp(null);
		expect(payload).toEqual({ username: "octocat", password: "hunter2" });
	});
});
