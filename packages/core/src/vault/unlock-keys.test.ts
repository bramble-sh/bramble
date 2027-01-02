import { afterEach, describe, expect, it } from "vitest";
import type { SyncedSettings } from "../sync/entries-payload";
import type { Hlc } from "../sync/hlc";
import { mergeEntriesPayload } from "../sync/vault-merge";
import { fakeVaultCrypto } from "../test/fake-vault-crypto";
import { bytesToBase64 } from "../util/bytes";
import {
	LEN_HMAC_SECRET_SALT,
	LEN_IV,
	LEN_SLOT_ID,
	LEN_VERIFIER,
	LEN_WRAP_IV,
	LEN_WRAPPED_VEK,
	MAX_SLOTS,
	type PasswordSlot,
	SLOT_KIND_PASSWORD,
	SLOT_KIND_WEBAUTHN,
	type Slot,
	type VaultBlob,
	type WebauthnSlot,
} from "../vault-format";
import { OLD_UNLOCK_RP_ID, UNLOCK_RP_ID } from "./reserved-rp";
import type { StoredKeyLabel, WebauthnKeyMeta } from "./slot-policy";
import {
	describeTravel,
	type KeyRecords,
	keysToPublish,
	keyTravels,
	MAX_TRAVELLING_KEYS,
	markOldKeys,
	NO_KEY_RECORDS,
	REMOVED,
	readKeyRecords,
	reconcileUnlockKeys,
	recordFor,
	recordsToPublish,
	sealKeyRecord,
	unlockKeySetting,
	unlockKeysPending,
	withKeysThatOpen,
} from "./unlock-keys";
import { browserBackend, setWebauthnBackend, setWebauthnRpId } from "./webauthn-ceremony";

// Security keys that travel between a vault's devices. See docs/security-key-sync.md.

function fillBytes(length: number, base = 0): Uint8Array {
	const arr = new Uint8Array(length);
	for (let i = 0; i < length; i++) arr[i] = (base + i) & 0xff;
	return arr;
}

function key(idBase: number): WebauthnSlot {
	return {
		kind: SLOT_KIND_WEBAUTHN,
		slotId: fillBytes(LEN_SLOT_ID, idBase),
		credentialId: fillBytes(40, idBase + 0x20),
		salt: fillBytes(LEN_HMAC_SECRET_SALT, idBase + 0x30),
		verifier: fillBytes(LEN_VERIFIER, idBase + 0x40),
		wrapIv: fillBytes(LEN_WRAP_IV, idBase + 0x50),
		wrappedVek: fillBytes(LEN_WRAPPED_VEK, idBase + 0x60),
	};
}

function password(): PasswordSlot {
	return {
		kind: SLOT_KIND_PASSWORD,
		slotId: fillBytes(LEN_SLOT_ID, 0xf0),
		salt: fillBytes(16, 1),
		verifier: fillBytes(LEN_VERIFIER, 2),
		wrapIv: fillBytes(LEN_WRAP_IV, 3),
		wrappedVek: fillBytes(LEN_WRAPPED_VEK, 4),
	};
}

const blob = (slots: Slot[]): VaultBlob => ({
	slots,
	entriesIv: fillBytes(LEN_IV),
	entriesCiphertext: new Uint8Array([1, 2, 3]),
});

const id = (slot: WebauthnSlot) => bytesToBase64(slot.slotId);
const hlc = (wall: number, node = "a"): Hlc => ({ wall, counter: 0, node });
const ids = (b: VaultBlob) =>
	b.slots.filter((s) => s.kind === SLOT_KIND_WEBAUTHN).map((s) => id(s as WebauthnSlot));

const ELSEWHERE = {
	rpId: UNLOCK_RP_ID,
	label: "YubiKey",
	addedAt: 1,
	addedBy: "dev-a",
	addedOn: "Firefox on Mac",
};
const added = (...slots: WebauthnSlot[]): KeyRecords => ({
	...NO_KEY_RECORDS,
	added: new Map(slots.map((s) => [id(s), { record: recordFor(s, ELSEWHERE), slot: s }])),
});
/** As before records were sealed. */
const unsealed = (...slots: WebauthnSlot[]): KeyRecords => ({
	...NO_KEY_RECORDS,
	unsealed: new Map(slots.map((s) => [id(s), recordFor(s, ELSEWHERE)])),
});
const removed = (...slots: WebauthnSlot[]): KeyRecords => ({
	...NO_KEY_RECORDS,
	removed: new Set(slots.map(id)),
});

const setting = (slot: WebauthnSlot, value: unknown, stamp = hlc(10)): SyncedSettings => ({
	[unlockKeySetting(id(slot))]: { hlc: stamp, value },
});

/** A label of a key this device added under the shared rpID with its PIN. */
const travelling = (over: Partial<StoredKeyLabel> = {}): StoredKeyLabel => ({
	label: "YubiKey",
	addedAt: 1,
	kind: "securityKey",
	uv: true,
	rpId: UNLOCK_RP_ID,
	roaming: true,
	...over,
});

afterEach(() => {
	setWebauthnRpId(undefined);
	setWebauthnBackend(browserBackend);
});

describe("which keys travel", () => {
	it("a security key a roaming authenticator answered, under the shared rpID, with its PIN", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(keyTravels(key(1), travelling())).toBe(true);
	});

	it.each<[string, Partial<StoredKeyLabel>]>([
		["a platform key", { kind: "platform" }],
		["one read without its PIN", { uv: false }],
		["one whose PIN use was never recorded", { uv: undefined }],
		["one this machine's own authenticator answered", { roaming: false }],
		["one under another rpID", { rpId: "example.com" }],
	])("not %s", (_name, over) => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(keyTravels(key(1), travelling(over))).toBe(false);
	});

	it("one from before new keys got an rpID of their own, too", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(keyTravels(key(1), travelling({ rpId: OLD_UNLOCK_RP_ID }))).toBe(true);
	});

	it("not Chrome's older keys, which are under the implicit rpID", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(keyTravels(key(1), travelling({ rpId: undefined }))).toBe(false);
	});

	it("an older Firefox key once its unlock recorded what answered", () => {
		setWebauthnRpId(UNLOCK_RP_ID, { implicitUsable: false });
		expect(keyTravels(key(1), travelling({ rpId: undefined, roaming: undefined }))).toBe(false);
		expect(keyTravels(key(1), travelling({ rpId: undefined }))).toBe(true);
	});

	it("an older key on a backend that reaches only security keys", () => {
		setWebauthnRpId(UNLOCK_RP_ID, { implicitUsable: false });
		setWebauthnBackend({ ...browserBackend, reachesOnlySecurityKeys: true });
		expect(keyTravels(key(1), travelling({ rpId: undefined, roaming: undefined }))).toBe(true);
	});

	it("not a key Bramble Desktop holds", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const held = { ...key(1), credentialId: new Uint8Array([0x42, 0x52, 0x4d, 0x55, 1]) };
		expect(keyTravels(held, travelling())).toBe(false);
	});

	it("not a slot with no label", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		expect(keyTravels(key(1), undefined)).toBe(false);
	});
});

describe("the keys to add again", () => {
	it("are those under the older rpID, by label or by its absence there", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const list = [1, 2, 3, 4, 5].map((v) => ({ slotIdB64: id(key(v)) }) as WebauthnKeyMeta);
		const marked = markOldKeys(list, {
			[id(key(1))]: travelling({ rpId: OLD_UNLOCK_RP_ID }),
			[id(key(2))]: travelling({ kind: "platform", rpId: undefined }),
			[id(key(3))]: travelling(),
			// Chrome's own rpID, which no page can ask for either.
			[id(key(4))]: travelling({ rpId: undefined }),
		});
		expect(marked.map((k) => k.olderKey)).toEqual([true, true, undefined, undefined, undefined]);
	});
});

describe("publishing this device's keys", () => {
	it("offers those that travel and have no record, oldest first", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const [a, b, c] = [key(1), key(2), key(3)];
		const labels = {
			[id(a)]: travelling({ addedAt: 30 }),
			[id(b)]: travelling({ addedAt: 10 }),
			[id(c)]: travelling({ kind: "platform" }),
		};
		expect(keysToPublish([a, b, c], labels, NO_KEY_RECORDS).map(id)).toEqual([id(b), id(a)]);
	});

	it("never publishes a key again once it was removed", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const a = key(1);
		expect(keysToPublish([a], { [id(a)]: travelling() }, removed(a))).toEqual([]);
		expect(keysToPublish([a], { [id(a)]: travelling() }, added(a))).toEqual([]);
	});

	it("stops at the limit", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const others = Array.from({ length: MAX_TRAVELLING_KEYS - 1 }, (_, i) => key(0x80 + i));
		const [a, b] = [key(1), key(2)];
		const labels = { [id(a)]: travelling({ addedAt: 1 }), [id(b)]: travelling({ addedAt: 2 }) };
		expect(keysToPublish([a, b], labels, added(...others)).map(id)).toEqual([id(a)]);
	});

	it("seals the record of a key that has one, which takes no more room", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const others = Array.from({ length: MAX_TRAVELLING_KEYS - 1 }, (_, i) => key(0x80 + i));
		const [a, b] = [key(1), key(2)];
		const labels = { [id(a)]: travelling({ addedAt: 1 }), [id(b)]: travelling({ addedAt: 2 }) };
		const records = { ...added(...others), unsealed: unsealed(b).unsealed };
		expect(keysToPublish([a, b], labels, records).map(id)).toEqual([id(b)]);
	});

	it("vouches for no key from another device until it has unlocked here", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const a = key(1);
		const untried = { [id(a)]: travelling({ untried: true }) };
		expect(keysToPublish([a], untried, unsealed(a))).toEqual([]);
		expect(keysToPublish([a], { [id(a)]: travelling() }, unsealed(a)).map(id)).toEqual([id(a)]);
	});

	it("writes a record that the vault's key opens, saying where the key was added", async () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const crypto = fakeVaultCrypto();
		await crypto.generateVek();
		const [ours, sealedAgain] = [key(1), key(2)];
		const labels = { [id(ours)]: travelling(), [id(sealedAgain)]: travelling({ label: "Mine" }) };
		const here = { addedBy: "dev-b", addedOn: "Chrome on Mac" };
		const out = await recordsToPublish(
			crypto,
			[ours, sealedAgain],
			labels,
			unsealed(sealedAgain),
			here,
		);
		const settings = Object.fromEntries(
			[...out].map(([name, value]) => [name, { hlc: hlc(1), value }]),
		);
		const { added: written } = await readKeyRecords(crypto, settings);
		expect(written.get(id(ours))?.record).toMatchObject({ label: "YubiKey", ...here });
		expect(written.get(id(sealedAgain))).toEqual({
			record: recordFor(sealedAgain, ELSEWHERE),
			slot: sealedAgain,
		});
	});
});

describe("reading the records", () => {
	async function vault() {
		const crypto = fakeVaultCrypto();
		await crypto.generateVek();
		return crypto;
	}

	it("takes a key whose record the vault's key opens, and a removal", async () => {
		const crypto = await vault();
		const [a, b] = [key(1), key(2)];
		const settings = {
			...setting(a, await sealKeyRecord(crypto, a, ELSEWHERE)),
			...setting(b, REMOVED),
		};
		expect(await readKeyRecords(crypto, settings)).toEqual({
			...added(a),
			removed: new Set([id(b)]),
		});
	});

	// A slot opens one vault key. A sync or a window that still had the key from before can bring its
	// record after the vault's key has changed.
	it("takes no key sealed under another vault key", async () => {
		const crypto = await vault();
		const a = key(1);
		const settings = setting(a, await sealKeyRecord(crypto, a, ELSEWHERE));
		await crypto.rotateVek();
		expect(await readKeyRecords(crypto, settings)).toEqual(NO_KEY_RECORDS);
	});

	it("takes no record copied to another key's setting, nor one whose slot names another", async () => {
		const crypto = await vault();
		const [a, b] = [key(1), key(2)];
		const copied = setting(a, await sealKeyRecord(crypto, b, ELSEWHERE));
		expect(await readKeyRecords(crypto, copied)).toEqual(NO_KEY_RECORDS);
		const forged = setting(a, recordFor(b, ELSEWHERE));
		expect(await readKeyRecords(crypto, forged)).toEqual(NO_KEY_RECORDS);
	});

	it("takes none that doesn't decode", async () => {
		const crypto = await vault();
		const settings = {
			...setting(key(1), { slot: "AAAA", rpId: UNLOCK_RP_ID, label: "", addedAt: 1 }),
			...setting(key(2), { v: 1, iv: "", ciphertext: "AAAA" }),
			[unlockKeySetting("junk")]: { hlc: hlc(1), value: 42 },
		};
		expect(await readKeyRecords(crypto, settings)).toEqual(NO_KEY_RECORDS);
	});

	it("tells a record from before they were sealed from the keys that travel", async () => {
		const a = key(1);
		const settings = setting(a, recordFor(a, ELSEWHERE));
		expect(await readKeyRecords(await vault(), settings)).toEqual(unsealed(a));
	});
});

describe("reconcileUnlockKeys", () => {
	it("writes a key added elsewhere into this file, with a label unlock can read", () => {
		const a = key(1);
		const out = reconcileUnlockKeys(blob([password()]), added(a), {});
		expect(ids(out.blob)).toEqual([id(a)]);
		expect(out.added).toEqual([id(a)]);
		expect(out.labels[id(a)]).toMatchObject({
			label: "YubiKey",
			kind: "securityKey",
			uv: true,
			rpId: UNLOCK_RP_ID,
			roaming: true,
			// Not this device's way in until it has unlocked here.
			untried: true,
		});
	});

	it("writes the slot exactly as the adding device had it", () => {
		const a = key(1);
		const out = reconcileUnlockKeys(blob([password()]), added(a), {});
		expect(out.blob.slots[1]).toEqual(a);
	});

	it("takes a removed key out of the file", () => {
		const a = key(1);
		const out = reconcileUnlockKeys(blob([password(), a]), removed(a), {});
		expect(ids(out.blob)).toEqual([]);
		expect(out.removed).toEqual([id(a)]);
	});

	it("keeps a removed key that is this device's last way in", () => {
		const a = key(1);
		const out = reconcileUnlockKeys(blob([a]), removed(a), {});
		expect(ids(out.blob)).toEqual([id(a)]);
		expect(out.kept).toEqual([id(a)]);
		expect(out.removed).toEqual([]);
	});

	it("keeps a removed key when only keys from other devices that never unlocked here would be left", () => {
		const [own, received] = [key(1), key(2)];
		const labels = { [id(received)]: { label: "x", addedAt: 1, untried: true as const } };
		const out = reconcileUnlockKeys(blob([own, received]), removed(own), labels);
		expect(out.kept).toEqual([id(own)]);
		// Once it has unlocked here, it counts.
		const tried = { [id(received)]: { label: "x", addedAt: 1 } };
		expect(reconcileUnlockKeys(blob([own, received]), removed(own), tried).removed).toEqual([
			id(own),
		]);
	});

	it("keeps a removed key when only a key Bramble Desktop holds would be left", () => {
		const a = key(1);
		const held = { ...key(2), credentialId: new Uint8Array([0x42, 0x52, 0x4d, 0x55, 1]) };
		const out = reconcileUnlockKeys(blob([a, held]), removed(a), {});
		expect(out.kept).toEqual([id(a)]);
	});

	it("never touches a slot no record names", () => {
		const local = key(1);
		const out = reconcileUnlockKeys(blob([password(), local]), NO_KEY_RECORDS, {});
		expect(out.blob.slots).toEqual([password(), local]);
		expect(out.added).toEqual([]);
		expect(out.removed).toEqual([]);
	});

	it("leaves a key out of a full file, keeping this device's own slots", () => {
		const own = Array.from({ length: MAX_SLOTS - 1 }, (_, i) => key(0x80 + i));
		const a = key(1);
		const out = reconcileUnlockKeys(blob([password(), ...own]), added(a), {});
		expect(out.noRoom).toEqual([id(a)]);
		expect(out.blob.slots).toHaveLength(MAX_SLOTS);
	});

	// A slot kind from a newer build may be there so that a key alone can't open the vault.
	it("adds no key to a file with a slot kind it doesn't know, and still takes one out", () => {
		const unknown = { kind: 0x7f, payload: new Uint8Array([1, 2, 3]) };
		const [a, b] = [key(1), key(2)];
		const out = reconcileUnlockKeys(
			blob([password(), b, unknown]),
			{ ...added(a), removed: removed(b).removed },
			{},
		);
		expect(out.blob.slots).toEqual([password(), unknown]);
		expect(out.added).toEqual([]);
		expect(out.labels).toEqual({});
		expect(out.removed).toEqual([id(b)]);
	});

	it("labels a key already in the file that has no label (a joined or restored vault)", () => {
		const a = key(1);
		const out = reconcileUnlockKeys(blob([password(), a]), added(a), {});
		expect(out.added).toEqual([]);
		expect(Object.keys(out.labels)).toEqual([id(a)]);
		expect(
			reconcileUnlockKeys(blob([password(), a]), added(a), { [id(a)]: travelling() }).labels,
		).toEqual({});
	});

	// Nothing says which vault key it opens.
	it("brings in no key whose record isn't sealed, and leaves its slot where it is", () => {
		const [here, elsewhere] = [key(1), key(2)];
		const out = reconcileUnlockKeys(blob([password(), here]), unsealed(here, elsewhere), {});
		expect(ids(out.blob)).toEqual([id(here)]);
		expect(out.added).toEqual([]);
		expect(out.removed).toEqual([]);
		expect(out.labels).toEqual({ [id(here)]: expect.objectContaining({ untried: true }) });
	});
});

describe("pending, without reading the file", () => {
	it("is nothing to do for a vault with no keys and no records", () => {
		expect(unlockKeysPending([], {}, NO_KEY_RECORDS)).toBe(false);
	});

	it("is something to do for a key to bring in, label, take out or publish", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const a = key(1);
		expect(unlockKeysPending([], {}, added(a))).toBe(true);
		expect(unlockKeysPending([a], {}, added(a))).toBe(true);
		expect(unlockKeysPending([a], { [id(a)]: travelling() }, added(a))).toBe(false);
		expect(unlockKeysPending([a], { [id(a)]: travelling() }, removed(a))).toBe(true);
		expect(unlockKeysPending([a], { [id(a)]: travelling() }, NO_KEY_RECORDS)).toBe(true);
	});

	it("is a record to seal, or to label its key from, only where the key is in the file", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const a = key(1);
		expect(unlockKeysPending([], {}, unsealed(a))).toBe(false);
		expect(unlockKeysPending([a], {}, unsealed(a))).toBe(true);
		expect(unlockKeysPending([a], { [id(a)]: travelling() }, unsealed(a))).toBe(true);
		const untried = { [id(a)]: travelling({ untried: true }) };
		expect(unlockKeysPending([a], untried, unsealed(a))).toBe(false);
	});
});

describe("the merge keeps a removal", () => {
	const merge = (a: SyncedSettings, b: SyncedSettings) =>
		mergeEntriesPayload(
			{ entries: [], tombstones: [], settings: a },
			{ entries: [], tombstones: [], settings: b },
		).settings!;

	it("over an add with a higher stamp, on either side", () => {
		const a = key(1);
		const add = setting(a, { v: 1, iv: "iv", ciphertext: "sealed" }, hlc(500, "fast"));
		const rm = setting(a, REMOVED, hlc(100, "slow"));
		expect(merge(add, rm)[unlockKeySetting(id(a))]!.value).toEqual(REMOVED);
		expect(merge(rm, add)[unlockKeySetting(id(a))]!.value).toEqual(REMOVED);
	});

	it("leaves every other setting to its stamps", () => {
		const older = { "vault.name": { hlc: hlc(1), value: "Old" } };
		const newer = { "vault.name": { hlc: hlc(2), value: "New" } };
		expect(merge(newer, older)["vault.name"]!.value).toBe("New");
		expect(merge(older, newer)["vault.name"]!.value).toBe("New");
	});
});

describe("Rotate secret and Pair again", () => {
	it("carry over the keys that open the new vault key, and what the user removed", async () => {
		const crypto = fakeVaultCrypto();
		await crypto.generateVek();
		const [before, now, clear, gone] = [key(1), key(2), key(3), key(4)];
		const dead = setting(before, await sealKeyRecord(crypto, before, ELSEWHERE));
		await crypto.rotateVek();
		const kept = {
			...setting(now, await sealKeyRecord(crypto, now, ELSEWHERE)),
			...setting(gone, REMOVED),
			"vault.name": { hlc: hlc(1), value: "V" },
		};
		const settings = { ...dead, ...setting(clear, recordFor(clear, ELSEWHERE)), ...kept };
		expect(await withKeysThatOpen(crypto, settings)).toEqual(kept);
		expect(await withKeysThatOpen(crypto, undefined)).toBeUndefined();
	});
});

describe("the key list", () => {
	const meta = (slot: WebauthnSlot, over: Partial<WebauthnKeyMeta> = {}): WebauthnKeyMeta => ({
		slotIdB64: id(slot),
		label: "YubiKey",
		addedAt: 1,
		kind: "securityKey",
		synced: false,
		...over,
	});

	it("says a key travels, and where another device added it", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const a = key(1);
		const [listed] = describeTravel([meta(a)], added(a), {}, "dev-b");
		expect(listed).toMatchObject({ travels: true, addedBy: "dev-a", addedOn: "Firefox on Mac" });
	});

	it("says so of a key whose record isn't sealed yet, too", () => {
		const a = key(1);
		const [listed] = describeTravel([meta(a)], unsealed(a), {}, "dev-b");
		expect(listed).toMatchObject({ travels: true, addedBy: "dev-a", addedOn: "Firefox on Mac" });
	});

	it("says nothing of where this device's own key was added", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const a = key(1);
		const [listed] = describeTravel([meta(a)], added(a), {}, "dev-a");
		expect(listed?.travels).toBe(true);
		expect(listed?.addedBy).toBeUndefined();
	});

	it("marks a key kept as the last way in", () => {
		const a = key(1);
		expect(describeTravel([meta(a)], removed(a), {}, "dev-a")[0]?.keptHere).toBe(true);
	});

	it("marks Chrome's older keys as working in this browser only", () => {
		setWebauthnRpId(UNLOCK_RP_ID);
		const a = key(1);
		const labels = { [id(a)]: travelling({ rpId: undefined }) };
		const listed = (of: Record<string, StoredKeyLabel>) =>
			describeTravel([meta(a)], NO_KEY_RECORDS, of, "dev-a")[0];
		expect(listed(labels)?.browserOnly).toBe(true);
		expect(listed({ [id(a)]: travelling() })?.browserOnly).toBeUndefined();
	});
});
