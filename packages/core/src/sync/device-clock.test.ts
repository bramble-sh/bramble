import { describe, expect, it } from "vitest";
import { DEVICE_ID_KEY, ensureDeviceId, isKeyBoundId, keyBoundId } from "./device-clock";
import { RosterIdSchema } from "./roster-limits";

function memoryMeta() {
	const store = new Map<string, string>();
	return {
		get: (k: string) => Promise.resolve(store.get(k)),
		set: (k: string, v: string) => {
			store.set(k, v);
			return Promise.resolve();
		},
		store,
	};
}

describe("ensureDeviceId", () => {
	it("generates and persists an id on first use", async () => {
		const m = memoryMeta();
		const id = await ensureDeviceId(m.get, m.set);
		expect(id).toMatch(/[0-9a-f-]{36}/);
		expect(m.store.get(DEVICE_ID_KEY)).toBe(id);
	});

	it("returns the same id on subsequent calls", async () => {
		const m = memoryMeta();
		const first = await ensureDeviceId(m.get, m.set);
		const second = await ensureDeviceId(m.get, m.set);
		expect(second).toBe(first);
	});
});

describe("keyBoundId", () => {
	const KEY = "bWVtYmVyLWtleQ==";

	it("makes a fresh id each time, which only its own key checks out against", () => {
		const id = keyBoundId(KEY);
		expect(keyBoundId(KEY)).not.toBe(id);
		expect(RosterIdSchema.safeParse(id).success).toBe(true);
		expect(isKeyBoundId(id, KEY)).toBe(true);
		expect(isKeyBoundId(id, "b3RoZXIta2V5")).toBe(false);
	});

	it("checks an id made by another version the same way", () => {
		// Pinned: an inviter refuses a joiner whose ids it reads differently.
		const pinned = "k1-000102030405060708090a0b-d7d32208f62b1c1e0078e4754357a28d";
		expect(isKeyBoundId(pinned, KEY)).toBe(true);
		// One spelling per id: the same nonce in capitals is another id.
		expect(isKeyBoundId(pinned.replace("08090a0b", "08090A0B"), KEY)).toBe(false);
	});

	it("turns down an id with its nonce or its tag changed, or one not made this way", () => {
		const id = keyBoundId(KEY);
		const [prefix, nonce = "", tag = ""] = id.split("-");
		const flip = (hex: string) => `${hex.slice(0, -1)}${hex.endsWith("0") ? "1" : "0"}`;
		expect(isKeyBoundId(`${prefix}-${flip(nonce)}-${tag}`, KEY)).toBe(false);
		expect(isKeyBoundId(`${prefix}-${nonce}-${flip(tag)}`, KEY)).toBe(false);
		expect(isKeyBoundId(`${prefix}-${nonce.toUpperCase()}-${tag.toUpperCase()}`, KEY)).toBe(false);
		expect(isKeyBoundId(`${id}x`, KEY)).toBe(false);
		expect(isKeyBoundId("7f1c4a52-0b6e-4e5f-9a3d-2c8b1e6f4d70", KEY)).toBe(false);
	});
});
