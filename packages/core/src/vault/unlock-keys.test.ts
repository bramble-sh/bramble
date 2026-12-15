import { afterEach, describe, expect, it } from "vitest";
import type { SyncedSettings } from "../sync/entries-payload";
import type { Hlc } from "../sync/hlc";
import { mergeEntriesPayload } from "../sync/vault-merge";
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
import type { StoredKeyLabel, WebauthnKeyMeta } from "./slot-policy";
import {
	describeTravel,
	keysToPublish,
	keyTravels,
	MAX_TRAVELLING_KEYS,
	REMOVED,
	reconcileUnlockKeys,
	recordFor,
	travellingKeys,
	unlockKeySetting,
	unlockKeysPending,
	withoutUnlockKeys,
	withUnlockKeysRemoved,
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

const added = (slot: WebauthnSlot, stamp = hlc(10), addedAt = 1): SyncedSettings => ({
	[unlockKeySetting(id(slot))]: {
		hlc: stamp,
		value: recordFor(slot, {
			label: "YubiKey",
			addedAt,
			addedBy: "dev-a",
			addedOn: "Firefox on Mac",
		}),
	},
});
const removed = (slot: WebauthnSlot, stamp = hlc(20)): SyncedSettings => ({
	[unlockKeySetting(id(slot))]: { hlc: stamp, value: REMOVED },
});

/** A label of a key this device added under the shared rpID with its PIN. */
const travelling = (over: Partial<StoredKeyLabel> = {}): StoredKeyLabel => ({
	label: "YubiKey",
	addedAt: 1,
	kind: "securityKey",
	uv: true,
	rpId: "bramble.sh",
	roaming: true,
	...over,
});

afterEach(() => {
	setWebauthnRpId(undefined);
	setWebauthnBackend(browserBackend);
});

describe("which keys travel", () => {
	it("a security key a roaming authenticator answered, under the shared rpID, with its PIN", () => {
		setWebauthnRpId("bramble.sh");
		expect(keyTravels(key(1), travelling())).toBe(true);
	});

	it.each<[string, Partial<StoredKeyLabel>]>([
		["a platform key", { kind: "platform" }],
		["one read without its PIN", { uv: false }],
		["one whose PIN use was never recorded", { uv: undefined }],
		["one this machine's own authenticator answered", { roaming: false }],
		["one under another rpID", { rpId: "example.com" }],
	])("not %s", (_name, over) => {
		setWebauthnRpId("bramble.sh");
		expect(keyTravels(key(1), travelling(over))).toBe(false);
	});

	it("not Chrome's older keys, which are under the implicit rpID", () => {
		setWebauthnRpId("bramble.sh");
		expect(keyTravels(key(1), travelling({ rpId: undefined }))).toBe(false);
	});

	it("an older Firefox key once its unlock recorded what answered", () => {
		setWebauthnRpId("bramble.sh", { implicitUsable: false });
		expect(keyTravels(key(1), travelling({ rpId: undefined, roaming: undefined }))).toBe(false);
		expect(keyTravels(key(1), travelling({ rpId: undefined }))).toBe(true);
	});

	it("an older key on a backend that reaches only security keys", () => {
		setWebauthnRpId("bramble.sh", { implicitUsable: false });
		setWebauthnBackend({ ...browserBackend, reachesOnlySecurityKeys: true });
		expect(keyTravels(key(1), travelling({ rpId: undefined, roaming: undefined }))).toBe(true);
	});

	it("not a key Bramble Desktop holds", () => {
		setWebauthnRpId("bramble.sh");
		const held = { ...key(1), credentialId: new Uint8Array([0x42, 0x52, 0x4d, 0x55, 1]) };
		expect(keyTravels(held, travelling())).toBe(false);
	});

	it("not a slot with no label", () => {
		setWebauthnRpId("bramble.sh");
		expect(keyTravels(key(1), undefined)).toBe(false);
	});
});

describe("publishing this device's keys", () => {
	it("offers those that travel and have no record, oldest first", () => {
		setWebauthnRpId("bramble.sh");
		const [a, b, c] = [key(1), key(2), key(3)];
		const labels = {
			[id(a)]: travelling({ addedAt: 30 }),
			[id(b)]: travelling({ addedAt: 10 }),
			[id(c)]: travelling({ kind: "platform" }),
		};
		expect(keysToPublish([a, b, c], labels, undefined).map(id)).toEqual([id(b), id(a)]);
	});

	it("never publishes a key again once it was removed", () => {
		setWebauthnRpId("bramble.sh");
		const a = key(1);
		expect(keysToPublish([a], { [id(a)]: travelling() }, removed(a))).toEqual([]);
		expect(keysToPublish([a], { [id(a)]: travelling() }, added(a))).toEqual([]);
	});

	it("stops at the limit", () => {
		setWebauthnRpId("bramble.sh");
		const others = Array.from({ length: MAX_TRAVELLING_KEYS - 1 }, (_, i) => key(0x80 + i));
		const settings = Object.assign({}, ...others.map((s) => added(s)));
		const [a, b] = [key(1), key(2)];
		const labels = { [id(a)]: travelling({ addedAt: 1 }), [id(b)]: travelling({ addedAt: 2 }) };
		expect(keysToPublish([a, b], labels, settings).map(id)).toEqual([id(a)]);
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
			rpId: "bramble.sh",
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
		const out = reconcileUnlockKeys(blob([password(), local]), {}, {});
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

	it("labels a key already in the file that has no label (a joined or restored vault)", () => {
		const a = key(1);
		const out = reconcileUnlockKeys(blob([password(), a]), added(a), {});
		expect(out.added).toEqual([]);
		expect(Object.keys(out.labels)).toEqual([id(a)]);
		expect(
			reconcileUnlockKeys(blob([password(), a]), added(a), { [id(a)]: travelling() }).labels,
		).toEqual({});
	});

	it("ignores a record whose slot names another slot id", () => {
		const [a, b] = [key(1), key(2)];
		const forged: SyncedSettings = {
			[unlockKeySetting(id(a))]: { hlc: hlc(1), value: recordFor(b, { label: "x", addedAt: 1 }) },
		};
		expect(reconcileUnlockKeys(blob([password()]), forged, {}).added).toEqual([]);
	});

	it("ignores a record that doesn't decode", () => {
		const a = key(1);
		const bad: SyncedSettings = {
			[unlockKeySetting(id(a))]: {
				hlc: hlc(1),
				value: { slot: "AAAA", rpId: "bramble.sh", label: "", addedAt: 1 },
			},
			[unlockKeySetting("junk")]: { hlc: hlc(1), value: 42 },
		};
		expect(reconcileUnlockKeys(blob([password()]), bad, {}).added).toEqual([]);
	});
});

describe("pending, without reading the file", () => {
	it("is nothing to do for a vault with no keys and no records", () => {
		expect(unlockKeysPending([], {}, undefined)).toBe(false);
	});

	it("is something to do for a key to bring in, label, take out or publish", () => {
		setWebauthnRpId("bramble.sh");
		const a = key(1);
		expect(unlockKeysPending([], {}, added(a))).toBe(true);
		expect(unlockKeysPending([a], {}, added(a))).toBe(true);
		expect(unlockKeysPending([a], { [id(a)]: travelling() }, added(a))).toBe(false);
		expect(unlockKeysPending([a], { [id(a)]: travelling() }, removed(a))).toBe(true);
		expect(unlockKeysPending([a], { [id(a)]: travelling() }, undefined)).toBe(true);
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
		const add = added(a, hlc(500, "fast"));
		const rm = removed(a, hlc(100, "slow"));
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
	it("rotation removes every travelling key, each above the add it replaces", () => {
		const [a, b] = [key(1), key(2)];
		const settings = {
			...added(a, hlc(50)),
			...added(b, hlc(70)),
			"vault.name": { hlc: hlc(1), value: "V" },
		};
		let wall = 0;
		const next = withUnlockKeysRemoved(settings, (replaced) => {
			wall = Math.max(wall, replaced.wall) + 1;
			return hlc(wall, "rot");
		})!;
		expect(travellingKeys(next).size).toBe(0);
		expect(next[unlockKeySetting(id(a))]!.value).toEqual(REMOVED);
		expect(next[unlockKeySetting(id(a))]!.hlc.wall).toBeGreaterThan(50);
		expect(next[unlockKeySetting(id(b))]!.hlc.wall).toBeGreaterThan(70);
		expect(next["vault.name"]).toEqual(settings["vault.name"]);
	});

	it("rotation leaves settings without keys as they were", () => {
		const settings = { "vault.name": { hlc: hlc(1), value: "V" } };
		expect(withUnlockKeysRemoved(settings, () => hlc(9))).toBe(settings);
		expect(withUnlockKeysRemoved(undefined, () => hlc(9))).toBeUndefined();
	});

	it("Pair again drops the device left behind's key records, removals included", () => {
		const [a, b] = [key(1), key(2)];
		const settings = { ...added(a), ...removed(b), "vault.name": { hlc: hlc(1), value: "V" } };
		expect(withoutUnlockKeys(settings)).toEqual({ "vault.name": settings["vault.name"] });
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
		setWebauthnRpId("bramble.sh");
		const a = key(1);
		const [listed] = describeTravel([meta(a)], added(a), {}, "dev-b");
		expect(listed).toMatchObject({ travels: true, addedBy: "dev-a", addedOn: "Firefox on Mac" });
	});

	it("says nothing of where this device's own key was added", () => {
		setWebauthnRpId("bramble.sh");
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
		setWebauthnRpId("bramble.sh");
		const a = key(1);
		const labels = { [id(a)]: travelling({ rpId: undefined }) };
		expect(describeTravel([meta(a)], undefined, labels, "dev-a")[0]?.browserOnly).toBe(true);
		const newer = { [id(a)]: travelling() };
		expect(describeTravel([meta(a)], undefined, newer, "dev-a")[0]?.browserOnly).toBeUndefined();
	});
});
