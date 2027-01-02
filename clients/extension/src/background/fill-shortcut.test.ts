import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type ChromeMockOptions,
	extensionSender,
	loadBackground,
	pageSender,
	setAutofillIndex,
	TEST_VEK_KEY,
} from "../test/test-harness";

// The fill shortcut (#215): Ctrl+Shift+L fills the page's login, also with "Autofill on web pages"
// off. Only the browser can deliver the command, so pressing it is what opens that tab to one fill.

const TAB = 11;
const LOGIN = {
	type: "login",
	id: "login1",
	hostnames: ["example.com"],
	name: "Example",
	username: "alice",
	password: "pw1",
};
const OFF = { localSeed: { "pref.autofillEnabled": false } };

async function unlocked(opts: ChromeMockOptions = {}) {
	const bg = await loadBackground({ sessionSeed: { [TEST_VEK_KEY]: "SEED" }, ...opts });
	await setAutofillIndex(bg, [LOGIN]);
	return bg;
}
type Bg = Awaited<ReturnType<typeof unlocked>>;

const press = async (bg: Bg, tabId = TAB) => {
	bg.fireCommand("fill-login", { id: tabId });
	await bg.flush();
};
const query = async (bg: Bg, tabId = TAB) =>
	(await bg.send({ type: "AUTOFILL_QUERY", hasLogin: true }, pageSender("example.com", tabId)))
		.resp;
const select = async (bg: Bg, tabId = TAB) =>
	(
		await bg.send(
			{ type: "AUTOFILL_SELECT", payload: { entryId: "login1" } },
			pageSender("example.com", tabId),
		)
	).resp;

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("the fill shortcut (#215)", () => {
	it("asks the tab it was pressed in to fill", async () => {
		const bg = await unlocked();
		await press(bg);
		expect(bg.state.tabMessages.map((m) => [m.tabId, m.message])).toContainEqual([
			TAB,
			{ type: "AUTOFILL_SHORTCUT" },
		]);
	});

	it("opens the unlock view when locked, and asks no tab", async () => {
		const bg = await loadBackground({ hasOpenPopup: true });
		await press(bg);
		expect(bg.chrome.action.openPopup).toHaveBeenCalled();
		expect(bg.state.tabMessages.filter((m) => m.message.type === "AUTOFILL_SHORTCUT")).toEqual([]);
	});

	it("answers an identity pick's follow-ups after the one fill it allowed", async () => {
		const jane = {
			type: "identity",
			id: "id1",
			name: "Jane",
			person: { first: "Jane" },
			address: { region: "ON", country: "CA" },
		};
		const bg = await loadBackground({ sessionSeed: { [TEST_VEK_KEY]: "SEED" }, ...OFF });
		await setAutofillIndex(bg, [LOGIN, jane]);
		const identity = async (payload: Record<string, unknown>) =>
			(
				await bg.send(
					{ type: "AUTOFILL_SELECT", payload: { entryId: "id1", langs: ["en"], ...payload } },
					pageSender("example.com", TAB),
				)
			).resp;
		await press(bg);
		const pick = await identity({ slots: ["name.first", "country"] });
		expect(pick.ok).toBe(true);
		expect(
			(await identity({ slots: ["region"], followUp: pick.data.pickToken })).data.payload,
		).toEqual({ kind: "identity", values: { region: ["ON", "Ontario"] } });
		expect((await identity({ slots: ["region"] })).ok).toBe(false);
	});

	it("lets that tab fill once while autofill on web pages is off", async () => {
		const bg = await unlocked(OFF);
		expect((await query(bg)).data.disabled).toBe(true);
		expect((await select(bg)).ok).toBe(false);

		await press(bg);
		expect((await query(bg)).data.logins.map((l: { id: string }) => l.id)).toEqual(["login1"]);
		const filled = await select(bg);
		expect(filled.ok).toBe(true);
		expect(filled.data.payload.password).toBe("pw1");

		expect((await select(bg)).ok).toBe(false);
		expect((await query(bg)).data.disabled).toBe(true);
	});

	it("opens no other tab", async () => {
		const bg = await unlocked(OFF);
		await press(bg);
		expect((await query(bg, 12)).data.disabled).toBe(true);
		expect((await select(bg, 12)).ok).toBe(false);
	});

	it("lapses after 30 seconds", async () => {
		const bg = await unlocked(OFF);
		vi.useFakeTimers({ toFake: ["Date"] });
		await press(bg);
		vi.setSystemTime(Date.now() + 30_001);
		expect((await select(bg)).ok).toBe(false);
	});

	it("ends when the vault locks", async () => {
		const bg = await unlocked(OFF);
		await press(bg);
		bg.fireCommand("lock-vault");
		await bg.flush();
		expect((await select(bg)).ok).toBe(false);
	});

	// #426: a later step of the sign-in (the password, the code) keeps to the login the shortcut
	// filled in this tab. The page's content script gets its id, and only among ids it already has.
	describe("the login it last filled in a tab", () => {
		const SECOND = { ...LOGIN, id: "login2", username: "bob", totp: "JBSWY3DPEHPK3PXP" };
		const twoLogins = async (opts: ChromeMockOptions = {}) => {
			const bg = await unlocked(opts);
			await setAutofillIndex(bg, [LOGIN, SECOND]);
			return bg;
		};
		const fill = async (bg: Bg, entryId: string, shortcut = true) =>
			(
				await bg.send(
					{ type: "AUTOFILL_SELECT", payload: { entryId, ...(shortcut ? { shortcut } : {}) } },
					pageSender("example.com", TAB),
				)
			).resp.ok;
		const named = async (bg: Bg, message = {}, sender = pageSender("example.com", TAB)) =>
			(await bg.send({ type: "AUTOFILL_QUERY", hasLogin: true, ...message }, sender)).resp.data
				.shortcutLoginId;

		it("is named to that tab's next pages, a code page too", async () => {
			const bg = await twoLogins();
			expect(await named(bg)).toBeUndefined();
			await press(bg);
			expect(await fill(bg, "login2")).toBe(true);
			expect(await named(bg)).toBe("login2");
			expect(await named(bg, { hasLogin: false, hasOtp: true })).toBe("login2");
		});

		it("is not named to another tab, nor to a site it isn't saved for", async () => {
			const bg = await twoLogins();
			await press(bg);
			await fill(bg, "login2");
			expect(await named(bg, {}, pageSender("example.com", 12))).toBeUndefined();
			expect(await named(bg, {}, pageSender("other.com", TAB))).toBeUndefined();
		});

		it("is forgotten after a pick from the list", async () => {
			const bg = await twoLogins();
			await press(bg);
			await fill(bg, "login2");
			await fill(bg, "login1", false);
			expect(await named(bg)).toBeUndefined();
		});

		it("is forgotten when the vault locks and when the tab closes", async () => {
			const bg = await twoLogins();
			await press(bg);
			await fill(bg, "login2");
			bg.fireTabRemoved(TAB);
			expect(await named(bg)).toBeUndefined();

			await press(bg);
			await fill(bg, "login2");
			await bg.send({ type: "CRYPTO_LOCK" });
			await bg.chrome.storage.session.set({ "vault.activeId": "v1" });
			await bg.send({ type: "CRYPTO_UNLOCK_WITH_VEK", payload: { vekB64: "NEW" } });
			await setAutofillIndex(bg, [LOGIN, SECOND]);
			expect((await query(bg)).data.logins).toHaveLength(2);
			expect(await named(bg)).toBeUndefined();
		});

		it("opens no second fill with autofill on web pages off", async () => {
			const bg = await twoLogins(OFF);
			await press(bg);
			expect(await fill(bg, "login1")).toBe(true);
			expect(await fill(bg, "login2")).toBe(false);
			expect((await query(bg)).data).toMatchObject({ disabled: true, logins: [] });
			await press(bg);
			expect(await named(bg)).toBe("login1");
			expect(await fill(bg, "login2")).toBe(true);
			expect(await fill(bg, "login1")).toBe(false);
		});
	});

	// The shortcut chooses for the user, so it passes over a
	// login with its own autofill off. A pick from the list still fills it.
	describe("a login with its own autofill off", () => {
		const offLogin = async (opts: ChromeMockOptions = {}) => {
			const bg = await loadBackground({ sessionSeed: { [TEST_VEK_KEY]: "SEED" }, ...opts });
			await setAutofillIndex(bg, [{ ...LOGIN, autofillEnabled: false }]);
			return bg;
		};
		const chosen = async (bg: Bg, shortcut: boolean) =>
			(
				await bg.send(
					{
						type: "AUTOFILL_SELECT",
						payload: { entryId: "login1", ...(shortcut ? { shortcut } : {}) },
					},
					pageSender("example.com", TAB),
				)
			).resp;

		it("is not filled by the shortcut with autofill on web pages off", async () => {
			const bg = await offLogin(OFF);
			await press(bg);
			expect((await chosen(bg, false)).ok).toBe(false);
		});

		it("is not filled by the shortcut with autofill on web pages on, but is by a pick", async () => {
			const bg = await offLogin();
			await press(bg);
			expect((await chosen(bg, true)).ok).toBe(false);
			expect((await chosen(bg, false)).ok).toBe(true);
		});
	});

	// docs/autofill.md, "Pressed while locked": bound to the unlock view and page document, no TTL.
	describe("pressing the shortcut while locked", () => {
		const TAB_INFO = {
			id: TAB,
			url: "https://example.com/login",
			windowId: 5,
			active: true,
		};
		const PENDING_KEY = "shortcut.pendingFill";
		const pageHolds = (_tabId: number, message: { type?: string }) =>
			message.type === "AUTOFILL_SHORTCUT_PENDING" ? { ok: true } : undefined;
		const loadFirefox = (opts: ChromeMockOptions = {}) => {
			vi.stubGlobal("location", { protocol: "moz-extension:" });
			return loadBackground({
				hasOpenPopup: true,
				openTabs: [{ ...TAB_INFO }],
				tabReply: pageHolds,
				...opts,
			});
		};
		/** A toolbar popup that claims its token at boot and echoes it on close while open. */
		const toolbarPopup = () => {
			const popup = { token: null as string | null, open: true };
			const runtimeReply = (message: { type?: string; payload?: { token?: string } }) =>
				message.type === "POPOUT_CLOSE_UNLOCK_POPUP" &&
				popup.open &&
				popup.token !== null &&
				message.payload?.token === popup.token
					? { ok: true, data: popup.token }
					: undefined;
			const claim = async (bg: Bg) => {
				const { resp } = await bg.send({ type: "POPOUT_CLAIM_UNLOCK_POPUP" }, extensionSender);
				popup.token = typeof resp?.data === "string" ? resp.data : null;
				return resp;
			};
			return { popup, runtimeReply, claim };
		};
		const loadMacPopup = async () => {
			vi.stubGlobal("navigator", {
				userAgent:
					"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
			});
			const view = toolbarPopup();
			const bg = await loadBackground({
				hasOpenPopup: true,
				openTabs: [{ ...TAB_INFO }],
				tabReply: pageHolds,
				runtimeReply: view.runtimeReply,
			});
			return { bg, ...view };
		};
		const pressLocked = async (bg: Bg, tab = TAB_INFO) => {
			bg.fireCommand("fill-login", tab);
			await bg.flush();
		};
		const unlock = async (bg: Bg) => {
			await bg.send({ type: "CRYPTO_UNWRAP_WEBAUTHN_SLOT", payload: {} }, extensionSender);
			await bg.flush();
		};
		const intentSent = (bg: Bg, tabId = TAB) =>
			bg.state.tabMessages
				.filter((m) => m.tabId === tabId && m.message.type === "AUTOFILL_SHORTCUT_PENDING")
				.at(-1)?.message.payload.intent as string | undefined;
		const shortcutMessages = (bg: Bg) =>
			bg.state.tabMessages.filter((m) => m.message.type === "AUTOFILL_SHORTCUT");
		const resumed = (tabId: number, intent: string | undefined, extra = {}) => ({
			tabId,
			message: { type: "AUTOFILL_SHORTCUT", payload: { resumed: true, intent, ...extra } },
		});

		it("unlocks in a detached window on Firefox and resumes filling", async () => {
			const bg = await loadFirefox(OFF);
			await pressLocked(bg);

			expect(bg.chrome.action.openPopup).not.toHaveBeenCalled();
			expect(bg.state.windowsCreated).toHaveLength(1);
			expect(bg.state.windowsCreated[0]?.url).toContain("popup.html?detached=1");
			expect(bg.state.session["popout.unlockWindowId"]).toBe(999);
			expect(bg.state.session["popout.anchorWindowId"]).toBe(5);
			const intent = intentSent(bg);
			expect(intent).toEqual(expect.any(String));
			expect(bg.state.session[PENDING_KEY]).toEqual({
				intent,
				tabId: TAB,
				view: { windowId: 999 },
			});
			expect(shortcutMessages(bg)).toEqual([]);

			await unlock(bg);
			await setAutofillIndex(bg, [LOGIN]);

			expect(bg.state.windowsRemoved).toEqual([999]);
			expect(bg.chrome.windows.update).toHaveBeenCalledWith(
				5,
				expect.objectContaining({ focused: true }),
			);
			expect(shortcutMessages(bg)).toEqual([resumed(TAB, intent)]);
			expect(bg.state.session[PENDING_KEY]).toBeUndefined();
			// The resumed fill carries a one-shot grant even when page autofill is off.
			const filled = await select(bg);
			expect(filled.ok).toBe(true);
			expect(filled.data.payload.password).toBe("pw1");
		});

		it("skips the toolbar popup on Linux Chromium too", async () => {
			vi.stubGlobal("navigator", {
				userAgent:
					"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
			});
			const bg = await loadBackground({
				hasOpenPopup: true,
				openTabs: [{ ...TAB_INFO }],
				tabReply: pageHolds,
			});
			await pressLocked(bg);
			expect(bg.chrome.action.openPopup).not.toHaveBeenCalled();
			expect(bg.state.windowsCreated).toHaveLength(1);
			expect(bg.state.session["popout.unlockWindowId"]).toBe(999);
		});

		it("closes the unlock toolbar popup and resumes filling on Chromium macOS", async () => {
			const { bg, claim } = await loadMacPopup();
			await pressLocked(bg);
			expect(bg.chrome.action.openPopup).toHaveBeenCalledOnce();
			expect(bg.state.windowsCreated).toHaveLength(0);

			const claimed = await claim(bg);
			expect(claimed).toEqual({ ok: true, data: expect.any(String) });
			expect(bg.state.session[PENDING_KEY]).toMatchObject({ view: { popupToken: claimed.data } });

			await unlock(bg);
			expect(bg.state.broadcasts).toContainEqual({
				type: "POPOUT_CLOSE_UNLOCK_POPUP",
				payload: { token: claimed.data },
			});
			expect(shortcutMessages(bg)).toEqual([resumed(TAB, intentSent(bg))]);
		});

		it("opens the toolbar popup on Safari and falls back to the unlock window when openPopup fails", async () => {
			vi.stubGlobal("location", { protocol: "safari-web-extension:" });
			const { runtimeReply, claim } = toolbarPopup();
			const bg = await loadBackground({
				hasOpenPopup: true,
				openTabs: [{ ...TAB_INFO }],
				tabReply: pageHolds,
				runtimeReply,
			});
			await pressLocked(bg);
			expect(bg.chrome.action.openPopup).toHaveBeenCalledOnce();
			expect(bg.state.windowsCreated).toHaveLength(0);
			await claim(bg);
			await unlock(bg);
			expect(shortcutMessages(bg)).toEqual([
				resumed(TAB, intentSent(bg), { allowUnfocusedTop: true }),
			]);

			const bgFallback = await loadBackground({
				hasOpenPopup: true,
				openTabs: [{ ...TAB_INFO }],
				tabReply: pageHolds,
			});
			bgFallback.chrome.action.openPopup = vi.fn(async () => {
				throw new Error("user gesture required");
			});
			await pressLocked(bgFallback);
			expect(bgFallback.state.windowsCreated).toHaveLength(1);
			expect(bgFallback.state.session["popout.unlockWindowId"]).toBe(999);
			await unlock(bgFallback);
			expect(bgFallback.state.windowsRemoved).toEqual([999]);
			expect(shortcutMessages(bgFallback)).toEqual([
				resumed(TAB, intentSent(bgFallback), { allowUnfocusedTop: true }),
			]);
		});

		it("moves to the tab of a repeated press that reuses the open unlock window", async () => {
			const secondTab = { id: 12, url: "https://example.com/login", windowId: 8, active: true };
			const bg = await loadFirefox({ openTabs: [{ ...TAB_INFO }, secondTab] });
			await pressLocked(bg, TAB_INFO);
			await pressLocked(bg, secondTab);
			expect(bg.state.windowsCreated).toHaveLength(1);
			expect(bg.state.session["popout.anchorWindowId"]).toBe(8);
			await unlock(bg);
			expect(bg.chrome.windows.update).toHaveBeenCalledWith(
				8,
				expect.objectContaining({ focused: true }),
			);
			expect(shortcutMessages(bg)).toEqual([resumed(12, intentSent(bg, 12))]);
		});

		it("waits on the unlock view however long the unlock takes", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const bg = await loadFirefox();
			await pressLocked(bg);
			vi.setSystemTime(Date.now() + 30 * 60_000);
			await unlock(bg);
			expect(shortcutMessages(bg)).toEqual([resumed(TAB, intentSent(bg))]);
		});

		it("survives the background restarting while the unlock window is open", async () => {
			const bg = await loadFirefox({
				sessionSeed: {
					[PENDING_KEY]: { intent: "held", tabId: TAB, view: { windowId: 999 } },
					"popout.unlockWindowId": 999,
				},
			});
			await unlock(bg);
			expect(shortcutMessages(bg)).toEqual([resumed(TAB, "held")]);
		});

		it("is tried once: a later unlock does not fill again", async () => {
			const bg = await loadFirefox();
			await pressLocked(bg);
			await unlock(bg);
			expect(shortcutMessages(bg)).toHaveLength(1);
			bg.fireCommand("lock-vault");
			await bg.flush();
			await unlock(bg);
			expect(shortcutMessages(bg)).toHaveLength(1);
		});

		it("leaves nothing waiting when the tab has no page to hold the press", async () => {
			const bg = await loadFirefox({ tabReply: undefined });
			await pressLocked(bg);
			expect(bg.state.windowsCreated).toHaveLength(1);
			expect(bg.state.session[PENDING_KEY]).toBeUndefined();
			await unlock(bg);
			expect(shortcutMessages(bg)).toEqual([]);
		});

		it("drops the pending fill when the tab closes or becomes inactive before unlock", async () => {
			const openTabs = [{ ...TAB_INFO }];
			const bg = await loadFirefox({ openTabs });
			await pressLocked(bg);
			openTabs[0]!.active = false;
			await unlock(bg);
			expect(shortcutMessages(bg)).toEqual([]);

			const bg2 = await loadFirefox();
			await pressLocked(bg2);
			bg2.fireTabRemoved(TAB);
			await bg2.flush();
			expect(bg2.state.session[PENDING_KEY]).toBeUndefined();
			await unlock(bg2);
			expect(shortcutMessages(bg2)).toEqual([]);
		});

		it("does not resume once the unlock window is gone", async () => {
			const bg = await loadFirefox();
			await pressLocked(bg);
			bg.fireWindowRemoved(999);
			await bg.flush();
			expect(bg.state.session[PENDING_KEY]).toBeUndefined();
			await unlock(bg);
			expect(shortcutMessages(bg)).toEqual([]);

			// Even if the close event was missed, a gone window neither resumes nor refocuses the anchor.
			const bg2 = await loadFirefox();
			await pressLocked(bg2);
			bg2.chrome.windows.update.mockClear();
			bg2.chrome.windows.remove = vi.fn(async () => {
				throw new Error("No window with id: 999.");
			});
			await unlock(bg2);
			expect(shortcutMessages(bg2)).toEqual([]);
			expect(bg2.chrome.windows.update).not.toHaveBeenCalled();
			expect(bg2.state.session[PENDING_KEY]).toBeUndefined();
		});

		it("does not resume once the unlock toolbar popup is gone", async () => {
			const first = await loadMacPopup();
			await pressLocked(first.bg);
			await first.claim(first.bg);
			first.popup.open = false;
			await first.bg.send(
				{ type: "POPOUT_UNLOCK_POPUP_CLOSED", payload: { token: first.popup.token } },
				extensionSender,
			);
			expect(first.bg.state.session[PENDING_KEY]).toBeUndefined();
			await unlock(first.bg);
			expect(shortcutMessages(first.bg)).toEqual([]);

			// Its pagehide message never arrived; the unlock comes from another view later.
			const second = await loadMacPopup();
			await pressLocked(second.bg);
			await second.claim(second.bg);
			second.popup.open = false;
			await unlock(second.bg);
			expect(shortcutMessages(second.bg)).toEqual([]);
			expect(second.bg.state.session[PENDING_KEY]).toBeUndefined();
		});

		it("does not resume when Immediate auto-lock keeps the unlock window open", async () => {
			const bg = await loadFirefox({ localSeed: { "pref.autoLockMinutes": -1 } });
			await pressLocked(bg);
			await unlock(bg);
			expect(bg.state.windowsRemoved).toEqual([]);
			expect(shortcutMessages(bg)).toEqual([]);
			expect(bg.state.session[PENDING_KEY]).toBeUndefined();
		});
	});
});
