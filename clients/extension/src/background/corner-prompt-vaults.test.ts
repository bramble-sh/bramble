import { emptyEntriesPayload, encodeEntriesPayload } from "@core/sync";
import { base64ToBytes, bytesToBase64 } from "@core/util/bytes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type BackgroundHarness,
	defaultOffscreen,
	extensionSender,
	loadBackground,
	type OffscreenResponse,
	pageSender,
	TEST_VEK_KEY,
	TWO_VAULTS,
} from "../test/test-harness";

// The save and update cards with more than one vault (docs/multiple-vaults.md, "Corner prompts").
// Vaults are kept in memory, each sealed in its own id: what is sealed for one opens for no other.

const disk = vi.hoisted(() => ({
	blobs: new Map<string, Uint8Array>(),
	meta: new Map<string, unknown>(),
}));
vi.mock("../storage", () => ({
	extensionStorage: {
		readVaultBlob: async (vaultId: string) => disk.blobs.get(vaultId),
		writeVaultBlob: async (blob: Uint8Array, vaultId: string) => void disk.blobs.set(vaultId, blob),
		getMeta: async (key: string) => disk.meta.get(key),
		setMeta: async (key: string, value: unknown) => void disk.meta.set(key, value),
	},
}));
vi.mock("@core/vault-format", async (importOriginal) => ({
	...((await importOriginal()) as Record<string, unknown>),
	decodeVaultBlob: (blob: Uint8Array) => ({
		slots: [],
		entriesIv: new Uint8Array(12),
		entriesCiphertext: blob,
	}),
	encodeVaultBlob: ({ entriesCiphertext }: { entriesCiphertext: Uint8Array }) => entriesCiphertext,
}));

const seal = (vaultId: string, text: string) =>
	bytesToBase64(new TextEncoder().encode(JSON.stringify([vaultId, text])));
function open(vaultId: string, sealed: string): string {
	const [owner, text] = JSON.parse(new TextDecoder().decode(base64ToBytes(sealed)));
	if (owner !== vaultId) throw new Error(`sealed in ${owner}, opened with ${vaultId}`);
	return text;
}

function offscreen(msg: Record<string, any>): OffscreenResponse {
	const p = msg.payload;
	const sealed = (text: string) => ({
		ciphertext: seal(msg.vaultId, text),
		iv: "AA==",
		wrappedDek: "AA==",
		dekIv: "AA==",
	});
	try {
		switch (msg.type) {
			case "CRYPTO_DECRYPT_OUTER":
			case "CRYPTO_DECRYPT":
				return { ok: true, data: open(msg.vaultId, p.ciphertext) };
			case "CRYPTO_DECRYPT_INDEX":
				return {
					ok: true,
					data: p.entries.map((e: { id: string; ciphertext: string }) => ({
						id: e.id,
						plaintext: open(msg.vaultId, e.ciphertext),
					})),
				};
			case "CRYPTO_ENCRYPT":
				return { ok: true, data: sealed(p.plaintextJson) };
			case "CRYPTO_ENCRYPT_OUTER":
				return { ok: true, data: sealed(p.plaintext) };
			default:
				return defaultOffscreen(msg);
		}
	} catch (err) {
		return { ok: false, error: String(err) };
	}
}

interface Login {
	id: string;
	username: string;
	password: string;
	host?: string;
}

function putVault(vaultId: string, logins: Login[]): void {
	const entries = logins.map(({ id, username, password, host = "example.com" }) => ({
		id,
		ciphertext: seal(
			vaultId,
			JSON.stringify({
				type: "login",
				name: `Example ${username}`,
				urls: [`https://${host}`],
				username,
				password,
			}),
		),
		iv: "AA==",
		wrappedDek: "AA==",
		dekIv: "AA==",
		hlc: { wall: 1, counter: 0, node: "seed" },
	}));
	const outer = encodeEntriesPayload({ ...emptyEntriesPayload(), entries });
	disk.blobs.set(vaultId, base64ToBytes(seal(vaultId, outer)));
}

/** The logins a vault holds on disk, as "username:password". Throws where one opens with another
 * vault's key only. */
function saved(vaultId: string): string[] {
	const blob = bytesToBase64(disk.blobs.get(vaultId)!);
	const { entries } = JSON.parse(open(vaultId, blob)) as { entries: { ciphertext: string }[] };
	return entries.map((e) => {
		const login = JSON.parse(open(vaultId, e.ciphertext));
		return `${login.username}:${login.password}`;
	});
}

const REGISTRY = [
	{ id: "v1", label: "Personal", createdAt: 1, color: "leaf" },
	{ id: "v2", label: "Family", createdAt: 2, color: "sky" },
];
const PERSONAL = { name: "Personal", color: "leaf" };
const FAMILY = { name: "Family", color: "sky" };
const TAB = 5;

beforeEach(() => {
	disk.blobs.clear();
	disk.meta.clear();
	disk.meta.set("vault.registry", { vaults: REGISTRY });
	disk.meta.set("dev.flagOverrides", { severalVaults: true });
	putVault("v1", []);
	putVault("v2", []);
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** Both listed, with v1 on screen; `openVaults` says which are unlocked. */
function start(openVaults = ["v1", "v2"], session: Record<string, unknown> = {}) {
	const veks = { v1: { [TEST_VEK_KEY]: "ONE" }, v2: { "vault.vek:v2": "TWO" } };
	return loadBackground({
		sessionSeed: Object.assign(
			{},
			...openVaults.map((id) => veks[id as keyof typeof veks]),
			session,
		),
		localSeed: TWO_VAULTS,
		offscreen,
	});
}

const page = (host = "example.com", tab = TAB) => pageSender(host, tab);
const capture = async (bg: BackgroundHarness, payload: object, sender = page()) =>
	(await bg.send({ type: "CORNER_PROMPT_CAPTURE", payload }, sender)).resp.data;
const answer = async (bg: BackgroundHarness, payload: object, sender = page()) =>
	(await bg.send({ type: "CORNER_PROMPT_RESPONSE", payload }, sender)).resp;
const unlock = (bg: BackgroundHarness, vaultId: string) =>
	bg.send({ type: "CRYPTO_UNWRAP_PASSWORD_SLOT", vaultId, payload: {} }, extensionSender);
const flush = async (bg: BackgroundHarness) =>
	(await bg.send({ type: "CORNER_FLUSH_HANDOFF" }, extensionSender)).resp;
const changed = (bg: BackgroundHarness) =>
	bg.state.broadcasts.filter((m) => m.type === "VAULT_CHANGED_EXTERNAL").map((m) => m.vaultId);
const parked = (bg: BackgroundHarness) => bg.state.session["cornerPrompt.handoff"] as any;

const BOB = { username: "bob", password: "bob-pw" };
const SAM = { id: "s", username: "sam", password: "sam-pw" };
const AMA = { id: "a", username: "ama", password: "ama-pw" };

describe("the vault a new login is suggested for", () => {
	it("is the one on screen, among all of them", async () => {
		const bg = await start(["v1"]);
		expect(await capture(bg, BOB)).toMatchObject({
			kind: "save-login",
			locked: false,
			vaultId: "v1",
			vaults: [
				{ id: "v1", ...PERSONAL, locked: false },
				{ id: "v2", ...FAMILY, locked: true },
			],
		});
	});

	it("is the one that has a login for the site, over the one on screen", async () => {
		putVault("v2", [AMA]);
		const bg = await start();
		expect(await capture(bg, BOB)).toMatchObject({ kind: "save-login", vaultId: "v2" });
	});

	it("is the one the tab was last filled from, which another tab knows nothing of", async () => {
		putVault("v2", [{ ...AMA, host: "work.test" }]);
		const bg = await start();
		await bg.send({ type: "AUTOFILL_QUERY", hasLogin: true }, page("work.test"));
		const fill = { type: "AUTOFILL_SELECT", payload: { entryId: "v2/a" } };
		expect((await bg.send(fill, page("work.test"))).resp.ok).toBe(true);
		expect((await capture(bg, BOB)).vaultId).toBe("v2");
		expect((await capture(bg, BOB, page("example.com", 6))).vaultId).toBe("v1");

		// It timed out since: back to the one on screen.
		bg.fireAlarm("vault:autolock:v2");
		await bg.flush();
		expect((await capture(bg, BOB)).vaultId).toBe("v1");
	});

	it("is forgotten with the tab", async () => {
		const bg = await start(["v1", "v2"], { "autofill.filledFrom.5": "v2" });
		bg.fireTabRemoved(TAB);
		await bg.flush();
		expect((await capture(bg, BOB)).vaultId).toBe("v1");
	});

	it("is not a question with one vault", async () => {
		disk.meta.set("vault.registry", { vaults: [REGISTRY[0]] });
		const card = await capture(await start(["v1"]), BOB);
		expect(card.kind).toBe("save-login");
		expect(card).not.toHaveProperty("vaults");
		expect(card).not.toHaveProperty("vaultId");
	});
});

describe("logins the vaults have already", () => {
	it("raises no card for one saved in a vault behind the screen", async () => {
		putVault("v2", [AMA]);
		const bg = await start();
		expect(await capture(bg, { username: "ama", password: "ama-pw" })).toBeNull();
		expect(bg.state.session[`capture.pending.${TAB}.example.com`]).toBeUndefined();
	});

	it("offers an update in the vault that has it, named and coloured", async () => {
		putVault("v2", [AMA]);
		const bg = await start();
		const card = await capture(bg, { username: "ama", password: "changed" });
		expect(card).toMatchObject({
			kind: "update-login",
			candidates: [{ id: "v2/a", username: "ama", vault: FAMILY }],
		});
		const chosenEntryId = card.candidates[0].id;
		const done = await answer(bg, { promptId: card.promptId, action: "update", chosenEntryId });
		expect(done).toEqual({ ok: true, data: null });
		expect(saved("v2")).toEqual(["ama:changed"]);
		expect(saved("v1")).toEqual([]);
		expect(changed(bg)).toEqual(["v2"]);
	});

	it("tells the same entry in two vaults apart", async () => {
		putVault("v1", [AMA]);
		putVault("v2", [AMA]);
		const bg = await start();
		const card = await capture(bg, { username: "ama", password: "changed" });
		expect(card.candidates.map((c: { id: string; vault: object }) => [c.id, c.vault])).toEqual([
			["v1/a", PERSONAL],
			["v2/a", FAMILY],
		]);
		await answer(bg, { promptId: card.promptId, action: "update", chosenEntryId: "v2/a" });
		expect([saved("v1"), saved("v2")]).toEqual([["ama:ama-pw"], ["ama:changed"]]);
	});

	it("saves as new beside the login picked", async () => {
		putVault("v2", [AMA]);
		const bg = await start();
		const { promptId } = await capture(bg, { username: "ama", password: "changed" });
		await answer(bg, { promptId, action: "save-new", chosenEntryId: "v2/a" });
		expect([saved("v1"), saved("v2")]).toEqual([[], ["ama:ama-pw", "ama:changed"]]);
	});

	it("keeps an update to the page's site in either vault", async () => {
		putVault("v2", [{ ...AMA, host: "bank.test" }]);
		const bg = await start();
		const { promptId } = await capture(bg, { username: "ama", password: "changed" });
		const done = await answer(bg, { promptId, action: "update", chosenEntryId: "v2/a" });
		expect(done.ok).toBe(false);
		expect([saved("v1"), saved("v2")]).toEqual([[], ["ama:ama-pw"]]);
	});
});

describe("saving in the vault picked", () => {
	it("writes there and nowhere else, and restarts its timer only", async () => {
		const bg = await start();
		const { promptId } = await capture(bg, BOB);
		delete bg.state.alarms["vault:autolock:v1"];
		delete bg.state.alarms["vault:autolock:v2"];
		const done = await answer(bg, { promptId, action: "save", vaultId: "v2" });
		expect(done).toEqual({ ok: true, data: null });
		expect([saved("v1"), saved("v2")]).toEqual([[], ["bob:bob-pw"]]);
		expect(changed(bg)).toEqual(["v2"]);
		expect(Object.keys(bg.state.alarms).filter((a) => a.startsWith("vault:autolock:"))).toEqual([
			"vault:autolock:v2",
		]);
		// And from there on it is a login they have.
		expect(await capture(bg, BOB)).toBeNull();
	});

	it("goes by what that vault has, not the others", async () => {
		putVault("v1", [SAM]);
		const bg = await start();
		const { promptId } = await capture(bg, { username: "bob", password: "sam-pw" });
		// Typed on the card: the login they have in Personal, wanted in Family as well.
		const edit = { editedUsername: "sam", vaultId: "v2" };
		await answer(bg, { promptId, action: "save", ...edit });
		expect([saved("v1"), saved("v2")]).toEqual([["sam:sam-pw"], ["sam:sam-pw"]]);
	});

	it("takes no vault it didn't offer", async () => {
		const bg = await start();
		const { promptId } = await capture(bg, BOB);
		const done = await answer(bg, { promptId, action: "save", vaultId: "v3" });
		expect(done.ok).toBe(false);
		expect([saved("v1"), saved("v2")]).toEqual([[], []]);
	});
});

describe("saving in a vault that is locked", () => {
	it("waits for that vault, on its own unlock screen, and is kept through another's", async () => {
		const bg = await start(["v1"]);
		const { promptId } = await capture(bg, BOB);
		const done = await answer(bg, { promptId, action: "save-unlock-first", vaultId: "v2" });
		expect(done).toEqual({ ok: true, data: null });
		expect(saved("v2")).toEqual([]);
		expect(parked(bg)).toMatchObject({ vaultId: "v2", capture: { username: "bob" } });
		expect(bg.state.session["vault.activeId"]).toBe("v2");
		expect(bg.state.windowsCreated).toHaveLength(1);

		expect((await flush(bg)).ok).toBe(false);
		expect(parked(bg)).toBeDefined();

		await unlock(bg, "v2");
		expect(await flush(bg)).toEqual({ ok: true, data: true });
		expect([saved("v1"), saved("v2")]).toEqual([[], ["bob:bob-pw"]]);
		expect(changed(bg)).toEqual(["v2"]);
		expect(parked(bg)).toBeUndefined();
	});

	it("does the same for a card answered as open after its vault timed out", async () => {
		const bg = await start();
		const { promptId } = await capture(bg, BOB);
		bg.fireAlarm("vault:autolock:v2");
		await bg.flush();
		await answer(bg, { promptId, action: "save", vaultId: "v2" });
		expect(parked(bg)).toMatchObject({ vaultId: "v2" });
		expect([saved("v1"), saved("v2")]).toEqual([[], []]);
	});

	it("updates the login that vault turns out to have", async () => {
		putVault("v2", [AMA]);
		const bg = await start(["v1"]);
		const card = await capture(bg, { username: "ama", password: "changed" });
		expect(card.kind).toBe("save-login");
		const reply = { promptId: card.promptId, action: "save-unlock-first", vaultId: "v2" };
		await answer(bg, reply);
		await unlock(bg, "v2");
		await flush(bg);
		expect(saved("v2")).toEqual(["ama:changed"]);
	});

	it("saves a second time nowhere when that vault has it already", async () => {
		putVault("v2", [AMA]);
		const bg = await start(["v1"]);
		const { promptId } = await capture(bg, { username: "ama", password: "ama-pw" });
		await answer(bg, { promptId, action: "save-unlock-first", vaultId: "v2" });
		await unlock(bg, "v2");
		await flush(bg);
		expect(saved("v2")).toEqual(["ama:ama-pw"]);
	});

	it("puts an update for a vault that timed out in that vault", async () => {
		putVault("v2", [AMA]);
		const bg = await start();
		const { promptId } = await capture(bg, { username: "ama", password: "changed" });
		bg.fireAlarm("vault:autolock:v2");
		await bg.flush();
		await answer(bg, { promptId, action: "update", chosenEntryId: "v2/a" });
		expect(parked(bg)).toMatchObject({ vaultId: "v2", entryId: "a" });
		await unlock(bg, "v2");
		await flush(bg);
		expect([saved("v1"), saved("v2")]).toEqual([[], ["ama:changed"]]);
	});
});

describe("with several open vaults turned off", () => {
	beforeEach(() => void disk.meta.delete("dev.flagOverrides"));

	it("asks about no vault, and saves in the one on screen", async () => {
		putVault("v2", [AMA]);
		const bg = await start();
		const card = await capture(bg, BOB);
		expect(card.kind).toBe("save-login");
		expect(card).not.toHaveProperty("vaults");
		expect(card).not.toHaveProperty("vaultId");
		const { promptId } = card;
		expect((await answer(bg, { promptId, action: "save", vaultId: "v2" })).ok).toBe(false);
		expect((await answer(bg, { promptId, action: "save" })).ok).toBe(true);
		expect([saved("v1"), saved("v2")]).toEqual([["bob:bob-pw"], ["ama:ama-pw"]]);
	});

	it("takes a login only another vault has for a new one", async () => {
		putVault("v2", [AMA]);
		const card = await capture(await start(), { username: "ama", password: "changed" });
		expect(card).toMatchObject({ kind: "save-login", username: "ama" });
	});
});
