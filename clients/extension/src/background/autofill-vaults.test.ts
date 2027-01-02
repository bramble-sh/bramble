import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type BackgroundHarness,
	type ChromeMockOptions,
	extensionSender,
	loadBackground,
	pageSender,
	TEST_VEK_KEY,
	TWO_VAULTS,
} from "../test/test-harness";

// Autofill from every open vault (docs/multiple-vaults.md, "Autofill from every open vault").

afterEach(() => {
	vi.unstubAllGlobals();
});

const ON = { "dev.flagOverrides": { severalVaults: true } };
const REGISTRY = {
	vaults: [
		{ id: "v1", label: "Personal", createdAt: 1, color: "leaf" },
		{ id: "v2", label: "Family", createdAt: 2, color: "sky" },
	],
};
const login = (id: string, username: string, password: string, more = {}) => ({
	type: "login",
	id,
	hostnames: ["example.com"],
	name: `Example ${username}`,
	username,
	password,
	...more,
});
const card = (id: string, name: string) => ({
	type: "card",
	id,
	name,
	brand: "Visa",
	cardholderName: "A",
	number: "4111111111111111",
	expMonth: "1",
	expYear: "2030",
	cvv: "123",
});
const identity = (id: string, name: string) => ({ type: "identity", id, name, email: `${id}@x.y` });

// "both" is in each vault, as after restoring a backup of one as another.
const PERSONAL = [
	login("p1", "sam", "pw-p1"),
	login("both", "ama", "personal-pw"),
	card("pc", "P"),
];
const FAMILY = [login("both", "ama", "family-pw"), login("f1", "home", "pw-f1"), card("fc", "F")];

async function setIndex(bg: BackgroundHarness, vaultId: string, entries: unknown[]): Promise<void> {
	const owner = (
		await bg.send({ type: "AUTOFILL_GET_SESSION_OWNER", payload: { vaultId } }, extensionSender)
	).resp.data;
	const set = await bg.send(
		{ type: "AUTOFILL_SET_INDEX", payload: { entries, owner } },
		extensionSender,
	);
	expect(set.resp).toEqual({ ok: true, data: null });
}

/** Personal (v1) on screen and Family (v2) open behind it. */
async function bothOpen(
	{
		personal = PERSONAL as unknown[],
		family = FAMILY as unknown[],
		registry = REGISTRY as unknown,
	} = {},
	options: ChromeMockOptions = {},
): Promise<BackgroundHarness> {
	const bg = await loadBackground({
		sessionSeed: { [TEST_VEK_KEY]: "ONE", "vault.vek:v2": "TWO" },
		localSeed: { ...TWO_VAULTS, ...ON, "vault.registry": registry },
		...options,
	});
	await setIndex(bg, "v2", family);
	await setIndex(bg, "v1", personal);
	return bg;
}

const TAB = 7;
const page = pageSender("example.com", TAB);
const query = async (bg: BackgroundHarness, sender = page) =>
	(
		await bg.send(
			{ type: "AUTOFILL_QUERY", hasLogin: true, hasCard: true, hasOtp: true, hasIdentity: true },
			sender,
		)
	).resp.data;
const select = async (bg: BackgroundHarness, entryId: string, more = {}, sender = page) =>
	(await bg.send({ type: "AUTOFILL_SELECT", payload: { entryId, ...more } }, sender)).resp;
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
const onScreen = (bg: BackgroundHarness, vaultId: string) =>
	bg.chrome.storage.session.set({ "vault.activeId": vaultId });

describe("several vaults open", () => {
	it("offers from each, grouped by vault with its name and colour, the one on screen first", async () => {
		const bg = await bothOpen();
		const result = await query(bg);
		expect(result.vaults).toEqual([
			{ name: "Personal", color: "leaf" },
			{ name: "Family", color: "sky" },
		]);
		expect(ids(result.logins)).toEqual(["v1/p1", "v1/both", "v2/both", "v2/f1"]);
		expect(result.logins.map((r: { vault: number }) => r.vault)).toEqual([0, 0, 1, 1]);
		expect(ids(result.cards)).toEqual(["v1/pc", "v2/fc"]);

		await onScreen(bg, "v2");
		const after = await query(bg);
		expect(after.vaults.map((v: { name: string }) => v.name)).toEqual(["Family", "Personal"]);
		expect(ids(after.logins)).toEqual(["v2/both", "v2/f1", "v1/p1", "v1/both"]);
	});

	it("names a vault to a page only when it has something for it", async () => {
		const bg = await bothOpen({ personal: [] });
		const result = await query(bg);
		expect(ids(result.logins)).toEqual(["v2/both", "v2/f1"]);
		expect(result.vaults).toEqual([{ name: "Family", color: "sky" }]);
		expect(result.logins.map((r: { vault: number }) => r.vault)).toEqual([0, 0]);

		const cardsOnly = await bothOpen({ personal: [], family: [card("fc", "F")] });
		const elsewhere = await query(cardsOnly, pageSender("elsewhere.example", TAB));
		expect(elsewhere.vaults).toEqual([{ name: "Family", color: "sky" }]);
		expect(ids(elsewhere.cards)).toEqual(["v2/fc"]);

		const none = await bothOpen({ personal: [login("p1", "a", "b")], family: [] });
		expect((await query(none, pageSender("elsewhere.example", TAB))).vaults).toEqual([]);
	});

	it("says nothing of vaults with one open, on screen or not", async () => {
		const bg = await loadBackground({
			sessionSeed: { "vault.vek:v2": "TWO" },
			localSeed: { ...TWO_VAULTS, ...ON, "vault.registry": REGISTRY },
		});
		await setIndex(bg, "v2", [...FAMILY, login("v2-old", "old", "pw-old")]);
		const result = await query(bg);
		expect(result.locked).toBe(false);
		expect(result.vaults).toBeUndefined();
		expect(result.logins[0]).not.toHaveProperty("vault");
		expect(ids(result.logins)).toEqual(["both", "f1", "v2-old"]);
		expect((await select(bg, "f1")).data.payload.password).toBe("pw-f1");
		// An entry whose own id only looks like a vault's.
		expect((await select(bg, "v2-old")).data.payload.password).toBe("pw-old");
	});

	it("fills from the vault the row is in, and restarts that vault's timer only", async () => {
		const bg = await bothOpen();
		for (const [row, password] of [
			["v1/both", "personal-pw"],
			["v2/both", "family-pw"],
		]) {
			expect((await select(bg, row!)).data.payload.password).toBe(password);
		}
		delete bg.state.alarms["vault:autolock:v1"];
		delete bg.state.alarms["vault:autolock:v2"];
		await select(bg, "v2/f1");
		expect(Object.keys(bg.state.alarms).filter((a) => a.startsWith("vault:autolock:"))).toEqual([
			"vault:autolock:v2",
		]);
	});

	it("holds a row from behind the screen to the page's site as well", async () => {
		const bg = await bothOpen();
		const elsewhere = pageSender("evil.test", TAB);
		expect(await select(bg, "v2/f1", {}, elsewhere)).toEqual({ ok: false, error: "unavailable" });
		expect(bg.state.alarms["vault:autolock:v2"]).toBeDefined();
		delete bg.state.alarms["vault:autolock:v2"];
		await select(bg, "v2/f1", {}, elsewhere);
		// A refused pick is no use of the vault.
		expect(bg.state.alarms["vault:autolock:v2"]).toBeUndefined();
	});

	it("still fills a row drawn while one was open, looking in the vault on screen first", async () => {
		const bg = await bothOpen();
		expect((await select(bg, "both")).data.payload.password).toBe("personal-pw");
		expect((await select(bg, "f1")).data.payload.password).toBe("pw-f1");
	});

	it("goes on with the others when the one on screen times out, and tells pages to ask again", async () => {
		const bg = await bothOpen({}, { openTabs: [{ id: TAB }] });
		bg.state.tabMessages.length = 0;
		bg.fireAlarm("vault:autolock:v1");
		await bg.flush();
		expect(bg.state.tabMessages.map((m) => m.message)).toContainEqual({
			type: "VAULT_LOCK_STATE",
			payload: { locked: false },
		});
		const result = await query(bg);
		expect(result.locked).toBe(false);
		expect(result.vaults).toBeUndefined();
		expect(ids(result.logins)).toEqual(["both", "f1"]);
		expect(await select(bg, "v1/p1")).toEqual({ ok: false, error: "unavailable" });
	});

	it("leaves out a vault folded into another", async () => {
		const [one, two] = REGISTRY.vaults;
		const hidden = { at: 1, blobHash: "h", into: "v1" };
		const bg = await bothOpen({ registry: { vaults: [one, { ...two, hidden }] } });
		const result = await query(bg);
		expect(result.vaults).toBeUndefined();
		expect(ids(result.logins)).toEqual(["p1", "both"]);
	});

	it("marks what was last used, and drops the mark with its vault", async () => {
		const bg = await bothOpen();
		await select(bg, "v2/f1");
		await select(bg, "v2/fc");
		const marked = await query(bg);
		expect(marked.carriedLoginId).toBe("v2/f1");
		expect(marked.carriedCardId).toBe("v2/fc");

		// The same id in the vault left is another login.
		await select(bg, "v2/both");
		bg.fireAlarm("vault:autolock:v2");
		await bg.flush();
		const left = await query(bg);
		expect(ids(left.logins)).toEqual(["p1", "both"]);
		expect(left.carriedLoginId).toBeUndefined();
		expect(left.carriedCardId).toBeUndefined();
	});

	it("starts afresh in a vault opened again", async () => {
		const bg = await bothOpen();
		await select(bg, "v2/f1");
		await select(bg, "v2/fc");
		bg.fireAlarm("vault:autolock:v2");
		await bg.flush();
		await bg.send(
			{ type: "CRYPTO_UNWRAP_PASSWORD_SLOT", vaultId: "v2", payload: {} },
			extensionSender,
		);
		await setIndex(bg, "v2", FAMILY);
		const again = await query(bg);
		expect(ids(again.logins)).toContain("v2/f1");
		expect(again.carriedLoginId).toBeUndefined();
		expect(again.carriedCardId).toBeUndefined();
	});

	it("marks no login of another vault that shares its id", async () => {
		const bg = await bothOpen();
		await select(bg, "v2/both");
		// Folded into Personal since, on this device or another.
		const [one, two] = REGISTRY.vaults;
		const hidden = { at: 1, blobHash: "h", into: "v1" };
		await bg.chrome.storage.local.set({ "vault.registry": { vaults: [one, { ...two, hidden }] } });
		const result = await query(bg);
		expect(ids(result.logins)).toEqual(["p1", "both"]);
		expect(result.carriedLoginId).toBeUndefined();
	});

	it("puts the identity last used first in its own vault's, and answers its follow-up", async () => {
		const bg = await bothOpen({
			personal: [identity("pa", "A"), identity("pb", "B")],
			family: [identity("fa", "A"), identity("fb", "B")],
		});
		const picked = await select(bg, "v2/fb", { slots: ["email"] });
		expect(picked.data.payload.values.email).toBe("fb@x.y");
		const result = await query(bg);
		expect(ids(result.identities)).toEqual(["v1/pa", "v1/pb", "v2/fb", "v2/fa"]);
		expect(result.carriedIdentityId).toBe("v2/fb");
		const more = { slots: ["email"], followUp: picked.data.pickToken };
		expect((await select(bg, "v2/fb", more)).data.payload.values.email).toBe("fb@x.y");
		expect((await select(bg, "v1/pb", more)).ok).toBe(false);
	});

	it("knows the login the shortcut filled last by its vault", async () => {
		const bg = await bothOpen();
		await select(bg, "v2/both", { shortcut: true });
		expect((await query(bg)).shortcutLoginId).toBe("v2/both");
	});

	it("opens a row's entry in the vault it is in", async () => {
		const bg = await bothOpen();
		await bg.send({ type: "POPOUT_OPEN", payload: { reason: "entry", entryId: "v2/f1" } }, page);
		expect(bg.state.session["popout.handoff"]).toEqual({ path: "/vault/f1", vaultId: "v2" });
		await bg.send({ type: "POPOUT_OPEN", payload: { reason: "entry", entryId: "p1" } }, page);
		expect(bg.state.session["popout.handoff"]).toEqual({ path: "/vault/p1", vaultId: "v1" });
	});

	it("fills a login launched from a window on a vault behind the active one", async () => {
		const bg = await bothOpen();
		await bg.send(
			{ type: "AUTOFILL_LAUNCH", payload: { entryId: "f1", url: "https://example.com/login" } },
			extensionSender,
		);
		const [tab] = bg.state.tabsCreated;
		expect(tab?.url).toBe("https://example.com/login");
		delete bg.state.alarms["vault:autolock:v1"];
		delete bg.state.alarms["vault:autolock:v2"];
		const claimed = await bg.send({ type: "AUTOFILL_LAUNCH_CLAIM" }, pageSender("example.com", 42));
		expect(claimed.resp.data.payload.password).toBe("pw-f1");
		expect(Object.keys(bg.state.alarms).filter((a) => a.startsWith("vault:autolock:"))).toEqual([
			"vault:autolock:v2",
		]);
	});

	it("a view on a vault that timed out clears no other vault's rows", async () => {
		const bg = await bothOpen();
		await select(bg, "v2/f1");
		bg.fireAlarm("vault:autolock:v1");
		await bg.flush();
		await bg.send({ type: "AUTOFILL_CLEAR_INDEX" }, extensionSender);
		const result = await query(bg);
		expect(ids(result.logins)).toEqual(["both", "f1"]);
		expect(result.carriedLoginId).toBe("f1");
	});
});

// Two keys can still be held with it off: making a vault leaves the last one's.
describe("with several open vaults turned off", () => {
	const localSeed = { ...TWO_VAULTS, "vault.registry": REGISTRY };

	it("offers the vault on screen's logins alone, and names no vault", async () => {
		const bg = await bothOpen({}, { localSeed });
		const result = await query(bg);
		expect(result.vaults).toBeUndefined();
		expect(ids(result.logins)).toEqual(["p1", "both"]);
		expect((await select(bg, "both")).data.payload.password).toBe("personal-pw");
		expect((await select(bg, "v2/f1")).ok).toBe(false);
		expect((await select(bg, "f1")).ok).toBe(false);
	});

	it("is locked once the vault on screen is", async () => {
		const bg = await bothOpen({}, { localSeed });
		bg.fireAlarm("vault:autolock:v1");
		await bg.flush();
		expect(await query(bg)).toMatchObject({ locked: true, logins: [], cards: [] });
	});

	it("follows the flags panel, whose overrides a page writes", async () => {
		const bg = await bothOpen({}, { localSeed });
		await bg.chrome.storage.local.set(ON);
		expect(ids((await query(bg)).logins)).toEqual(["v1/p1", "v1/both", "v2/both", "v2/f1"]);
		await bg.chrome.storage.local.remove(Object.keys(ON));
		expect(ids((await query(bg)).logins)).toEqual(["p1", "both"]);
	});
});
