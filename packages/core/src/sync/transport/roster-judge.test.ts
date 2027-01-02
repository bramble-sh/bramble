// What a device the roster doesn't hold can make this one keep, from the roster it sends when heard
// out (docs/p2p-sync-revocation-hardening.md, "A device the roster doesn't hold").
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	canonicalRosterEntry,
	decodeRoster,
	encodeRoster,
	keyBoundId,
	mergeRemoteRoster,
	type RosterEntry,
} from "..";
import { type AdmissionRecord, admittedDevice, canonicalAdmit } from "../admission";
import {
	admissionStore,
	mergeWaiting,
	type WaitingDevice,
	waitingReason,
} from "../admission-store";
import { activeDevices, carriesRevokedKey, type RosterPayload, revokeDevice } from "../roster";
import { judgeIntroduction, judgeRosterEnvelope, type RosterVerifyWasm } from "./roster-judge";

const DEC_1 = Date.UTC(2026, 11, 1);
/** A stand-in for Ed25519: a signature is the key and the message it signs. */
const sign = (key: string, message: string) => `${key}|${message}`;
const wasm: RosterVerifyWasm = {
	roster_verify: (key: string, message: string, sig: string) => sig === sign(key, message),
};
const signed = (unsigned: RosterEntry): RosterEntry => ({
	...unsigned,
	sig: sign(unsigned.sigKey ?? "", canonicalRosterEntry(unsigned)),
});
const entry = (id: string, publicKey: string, extra: Partial<RosterEntry> = {}): RosterEntry =>
	signed({
		id,
		publicKey,
		label: id.slice(0, 16),
		addedAt: DEC_1 - 86_400_000,
		hlc: { wall: DEC_1 - 86_400_000, counter: 0, node: id.slice(0, 16) },
		sigKey: `sig-${publicKey}`,
		...extra,
	});
const admit = (key: string, ...entries: RosterEntry[]): AdmissionRecord => {
	const devices = entries.map(admittedDevice);
	return { kind: "admit", key, devices, sig: sign(key, canonicalAdmit(devices)) };
};
const laptop = entry("laptop", "LAPTOP01");
const keyed = { slotId: "slot", key: "K", previous: [] };

/** Hear `phone` introduce itself with `records`, on a laptop that knows only itself. */
function hear(
	phone: RosterEntry,
	records: AdmissionRecord[] = [admit("K", phone)],
	state: typeof keyed | null = keyed,
) {
	return judgeIntroduction(
		{
			roster: { devices: [laptop], revoked: [], records: [admit("K", laptop)] },
			wasm,
			fetchAdmission: async () => state,
		},
		JSON.stringify({ devices: [phone, laptop], revoked: [], records }),
		phone.publicKey,
		DEC_1,
	);
}

describe("what one hearing can make this device store", () => {
	it("an introduced entry's size is bounded", async () => {
		const huge = entry("x".repeat(2 * 1024 * 1024), "PHONE001");
		const heard = await judgeIntroduction(
			{
				roster: { devices: [laptop], revoked: [] },
				wasm,
				fetchAdmission: async () => keyed,
			},
			encodeRoster({ devices: [huge, laptop], revoked: [] }),
			huge.publicKey,
			DEC_1,
		);
		// Kept: a 2 MiB id, self-signed, from anyone holding the group key.
		const stored = JSON.stringify(mergeWaiting([], heard ? [heard] : [], DEC_1));
		expect(stored.length).toBeLessThan(64 * 1024);
	});

	it("keeps a device as every build writes it", async () => {
		for (const id of ["8c1e8a66-b84c-44ee-b48e-35246e3d533e", keyBoundId("PHONE001")]) {
			const phone = entry(id, "PHONE001", {
				label: "Android device",
				hlc: { wall: DEC_1 - 86_400_000, counter: 0, node: id },
			});
			const heard = await hear(phone);
			expect(heard?.entry).toEqual(phone);
			expect(heard?.records).toEqual([admit("K", phone)]);
			expect(heard?.introduced).toBe(true);
		}
	});

	it("refuses an id or stamp that isn't a device id", async () => {
		for (const id of ["has space", "ünïcode", "x".repeat(65), "line\nbreak"]) {
			expect(await hear(entry(id, "PHONE001", { hlc: { wall: 1, counter: 0, node: "n" } }))).toBe(
				null,
			);
		}
		const odd = entry("phone", "PHONE001", { hlc: { wall: 1, counter: 0, node: "a b" } });
		expect(await hear(odd)).toBeNull();
	});

	// A member this laptop hasn't heard of yet keeps its id: another key can't claim it here.
	it("refuses an id bound to another device's key", async () => {
		const theirs = keyBoundId("MEMBER01");
		expect(await hear(entry(theirs, "PHONE001"))).toBeNull();
		expect(await hear(entry(keyBoundId("PHONE001"), "PHONE001"))).not.toBeNull();
	});

	it("refuses a name longer than any device gives itself", async () => {
		expect(await hear(entry("phone", "PHONE001", { label: "x".repeat(65) }))).toBeNull();
		expect(await hear(entry("phone", "PHONE001", { label: "x".repeat(64) }))).not.toBeNull();
	});

	it("refuses keys and signatures that aren't shaped like them", async () => {
		expect(await hear(entry("phone", "PHONE001", { sigKey: "not a key" }))).toBeNull();
		expect(await hear(entry("phone", "PHONE001", { sigKey: "k".repeat(65) }))).toBeNull();
		expect(await hear(entry("phone", "PHONE001", { admissionKey: "x".repeat(65) }))).toBeNull();
		const longSig = { ...entry("phone", "PHONE001"), sig: "s".repeat(513) };
		expect(await hear(longSig)).toBeNull();
	});

	it("refuses an added date no Date can hold", async () => {
		expect(await hear(entry("phone", "PHONE001", { addedAt: 9e15 }))).toBeNull();
	});

	it("drops the legacy admission it carries, which nothing signed", async () => {
		const phone = entry("phone", "PHONE001");
		const heard = await hear({ ...phone, admission: { by: "laptop", sig: "made-up" } });
		expect(heard?.entry).toEqual(phone);
	});

	it("keeps a device no record names with none: shown by its key alone, never let in", async () => {
		// Desktop 0.23.0, a build before admission, or one whose master password wasn't typed since it
		// updated: it has no record of its own, and it's a real device the user should hear about.
		const phone = entry("phone", "PHONE001");
		expect(await hear(phone, [])).toEqual({
			entry: phone,
			records: [],
			at: DEC_1,
			introduced: true,
		});
		const other = entry("tablet", "TABLET01");
		expect((await hear(phone, [admit("K", other)]))?.records).toEqual([]);
	});

	it("keeps only records this device trusts, once it has a key", async () => {
		// Anyone holding the group key can sign a record under a key it made up.
		const phone = entry("phone", "PHONE001");
		expect((await hear(phone, [admit("MadeUp", phone)]))?.records).toEqual([]);
		expect((await hear(phone, [admit("MadeUp", phone), admit("K", phone)]))?.records).toEqual([
			admit("K", phone),
		]);
	});

	it("keeps what records name it on a device with no key, to check once the password is typed", async () => {
		const phone = entry("phone", "PHONE001");
		expect((await hear(phone, [admit("J", phone)], null))?.records).toEqual([admit("J", phone)]);
	});

	it("keeps four records at most, small ones first, and none naming dozens of devices", async () => {
		const phone = entry("phone", "PHONE001");
		const crowd = Array.from({ length: 40 }, (_, n) => entry(`d${n}`, `DEVICE${n}`));
		const records = [
			admit("K", phone, ...crowd),
			...["K", "J1", "J2", "J3", "J4"].map((key) => admit(key, phone)),
		];
		// On a device with no key, which keeps what it can't check yet.
		const heard = await hear(phone, records, null);
		expect(heard?.records).toHaveLength(4);
		expect(heard?.records.every((r) => r.kind === "admit" && r.devices.length === 1)).toBe(true);
		expect(JSON.stringify(heard).length).toBeLessThan(16 * 1024);
	});
});

describe("what hearings make a device keep", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(DEC_1);
	});
	afterEach(() => vi.useRealTimers());

	/** A laptop with its key, its stored group and waiting list, as the hosts keep them. */
	function laptopStore() {
		const values = new Map<string, unknown>([
			["sync.group", { groupKey: "g", roster: { devices: [laptop], revoked: [] } }],
			["sync.admission", keyed],
		]);
		const store = admissionStore(
			{
				getMeta: async <T>(k: string) => structuredClone(values.get(k)) as T,
				setMeta: async (k: string, v: unknown) => {
					values.set(k, structuredClone(v));
				},
			},
			(k) => k,
		);
		const roster = () => (values.get("sync.group") as { roster: RosterPayload }).roster;
		const heard = async (device: RosterEntry, records: AdmissionRecord[]) =>
			(await judgeIntroduction(
				{ roster: roster(), wasm, fetchAdmission: async () => keyed },
				encodeRoster({ devices: [device], revoked: [], records }),
				device.publicKey,
			)) as WaitingDevice;
		return { store, roster, heard };
	}

	it("never lets a device in on its own records without the user's tap, even once a member's roster named it", async () => {
		// The re-review's case: desktop 0.23.0 relays a roster naming X with no record (it strips
		// them), then X introduces itself with a record under the master password's key.
		const { store, roster, heard } = laptopStore();
		const X = entry("xat", "XATTACK1");
		await store.addWaiting([{ entry: X, records: [], at: DEC_1 }]);
		const w = await heard(X, [admit("K", X)]);
		expect(w.introduced).toBe(true);
		expect((await store.addWaiting([w])).kept).toEqual([X.id]);
		expect(roster().devices.map((d) => d.id)).toEqual(["laptop"]);
		const [kept] = await store.waiting();
		expect(kept?.introduced).toBe(true);
		expect(kept?.records).toEqual([admit("K", X)]);
	});

	it("can't fill the list with junk under made-up keys, nor call it another password", async () => {
		const { store, heard } = laptopStore();
		for (let i = 0; i < 8; i++) {
			const junk = entry(`j${i}`, `JUNKDEV${i}`);
			const w = await heard(junk, [admit(`MadeUp${i}`, junk)]);
			expect(waitingReason(w, "K", [])).toBe("unvouched");
			await store.addWaiting([w]);
		}
		expect(await store.waiting()).toHaveLength(2);
		const real = entry("phone", "PHONE001");
		expect(await store.addWaiting([await heard(real, [admit("K", real)])])).toEqual({
			kept: ["phone"],
			full: [],
		});
	});
});

describe("a member's roster", () => {
	const local: RosterPayload = { devices: [laptop], revoked: [], records: [admit("K", laptop)] };
	const phone = entry("phone", "PHONE001");
	const judge = (remote: RosterPayload, held: RosterPayload) =>
		judgeRosterEnvelope(
			{ roster: held, wasm, fetchAdmission: async () => keyed },
			JSON.stringify(remote),
			held,
			{ signatures: true, admission: true },
		);
	/** What `held` becomes: judged, then merged, as every host does. */
	const take = async (remote: RosterPayload, held: RosterPayload = local) => {
		const judged = await judge(remote, held);
		return judged ? mergeRemoteRoster(held, decodeRoster(judged.roster), DEC_1) : held;
	};
	const removals = (n: number, from = 0) =>
		Array.from({ length: n }, (_, i) => ({
			id: `gone${from + i}`,
			hlc: { wall: DEC_1 - 100_000 + from + i, counter: 0, node: "laptop" },
		}));
	const keys = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `KEY${from + i}`);
	const devices = (n: number) => Array.from({ length: n }, (_, i) => entry(`d${i}`, `DEVICE${i}`));
	const stamp = { wall: DEC_1 - 1000, counter: 0, node: "laptop" };
	const ids = (roster: RosterPayload) => activeDevices(roster).map((d) => d.id);

	it("is merged up to far more devices, removals and records than any group has", async () => {
		const others = devices(255);
		const merged = await take({
			devices: [laptop, ...others],
			revoked: removals(4096),
			revokedKeys: keys(4096),
			records: [admit("K", laptop), ...others.map((d) => admit("K", d))],
		});
		expect(merged.devices).toHaveLength(256);
		expect(merged.revoked).toHaveLength(4096);
		expect(merged.revokedKeys).toHaveLength(4096);
		expect(merged.records).toHaveLength(256);
	});

	it("brings what fits past those caps and no more, so ours can't grow without end", async () => {
		const others = devices(300);
		const remote: RosterPayload = {
			devices: [laptop, ...others],
			revoked: removals(5000),
			revokedKeys: keys(5000),
			records: [
				...Array.from({ length: 5 }, (_, i) => admit("K", ...others.slice(i * 60, (i + 1) * 60))),
				...others.flatMap((d) => [1, 2, 3, 4].map((n) => admit("K", d, entry(`x${n}`, `X${n}`)))),
			],
		};
		let held = local;
		// A roster's records are checked 256 at a time.
		for (let i = 0; i < 6; i++) held = await take(remote, held);
		expect(held.devices).toHaveLength(256);
		expect(held.revoked).toHaveLength(4096);
		expect(held.revokedKeys).toHaveLength(4096);
		expect(held.records).toHaveLength(1024);
		expect(ids(held)).toContain("laptop");
	});

	it("removes a device ours lists, however many removals there are already", async () => {
		for (const count of [4095, 4096, 5000]) {
			const held = {
				...local,
				devices: [laptop, phone],
				revoked: removals(count),
				revokedKeys: keys(count),
			};
			const merged = await take(revokeDevice(held, "phone", stamp), held);
			expect(ids(merged)).toEqual(["laptop"]);
			expect(merged.revoked).toHaveLength(count + 1);
			expect(merged.revokedKeys).toHaveLength(count + 2);
			expect(carriesRevokedKey(merged, phone)).toBe(true);
		}
	});

	it("removes it too when it goes by key alone", async () => {
		const held = { ...local, devices: [laptop, phone], revokedKeys: keys(4096) };
		const merged = await take(
			{ devices: [laptop], revoked: [], revokedKeys: [...keys(4096), "PHONE001"] },
			held,
		);
		expect(ids(merged)).toEqual(["laptop"]);
	});

	it("removes it whatever else there is too much of", async () => {
		const held = { ...local, devices: [laptop, phone] };
		const merged = await take(
			{
				devices: [laptop, ...devices(300)],
				revoked: [...removals(5000), { id: "phone", hlc: stamp }, ...removals(100, 5000)],
				revokedKeys: [...keys(5000), "PHONE001"],
				records: Array.from({ length: 1100 }, (_, i) => admit(`J${i}`, laptop)),
			},
			held,
		);
		expect(ids(merged)).toEqual(["laptop"]);
		expect(merged.revoked.length).toBeLessThanOrEqual(4097);
		expect(merged.revokedKeys?.length).toBeLessThanOrEqual(4097);
	});

	it("takes the newest removals first where there isn't room for all", async () => {
		const held = { ...local, revoked: removals(4094) };
		const merged = await take({ devices: [laptop], revoked: removals(10, 4094) }, held);
		const taken = merged.revoked.map((t) => t.id).filter((id) => Number(id.slice(4)) >= 4094);
		expect(taken.sort()).toEqual(["gone4102", "gone4103"]);
	});

	it("still brings changes to one past a cap already, only no more of what it has too many of", async () => {
		const held = { ...local, revoked: removals(5000) };
		const renamed = entry("laptop", "LAPTOP01", {
			label: "Renamed",
			hlc: { wall: DEC_1 - 1000, counter: 0, node: "laptop" },
		});
		const merged = await take({ devices: [renamed], revoked: removals(5010) }, held);
		expect(merged.devices[0]?.label).toBe("Renamed");
		expect(merged.revoked).toHaveLength(5000);
	});

	it("a removal there was no room for lands once ours lists the device", async () => {
		const held = { ...local, revoked: removals(4096) };
		const theirs = revokeDevice({ ...held, devices: [laptop, phone] }, "phone", stamp);
		const without = await take(theirs, held);
		expect(without.revoked).toHaveLength(4096);
		// A member that missed the removal still names the phone.
		const listed = await take(
			{ devices: [laptop, phone], revoked: [], records: [admit("K", phone)] },
			without,
		);
		expect(ids(listed)).toEqual(["laptop", "phone"]);
		expect(ids(await take(theirs, listed))).toEqual(["laptop"]);
	});
});
