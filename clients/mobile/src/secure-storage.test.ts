import { KeychainAccess } from "@aparajita/capacitor-secure-storage";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The Keychain items behind sync identity stay on this phone: a backup restored onto another phone
// must not let it pass as this one. Items from before move without ever being lost.

const h = vi.hoisted(() => ({
	items: new Map<string, { data: string; access?: number }>(),
	/** Makes the next write of this name store nothing, or throw. */
	lost: new Set<string>(),
	failing: new Set<string>(),
}));

vi.mock("@aparajita/capacitor-secure-storage", async (importOriginal) => {
	const real = await importOriginal<typeof import("@aparajita/capacitor-secure-storage")>();
	return {
		KeychainAccess: real.KeychainAccess,
		SecureStorage: {
			get: async (key: string) => {
				const item = h.items.get(key);
				return item ? JSON.parse(item.data) : null;
			},
			set: async (
				key: string,
				data: unknown,
				_convertDate?: boolean,
				_sync?: boolean,
				access?: number,
			) => {
				if (h.failing.has(key)) throw new Error("osError");
				if (!h.lost.has(key)) h.items.set(key, { data: JSON.stringify(data), access });
			},
			removeItem: async (key: string) => {
				h.items.delete(key);
			},
		},
	};
});

const { secureStorage } = await import("./secure-storage");

const KEY = "sync.deviceKeypair";
const BOUND = `${KEY}.thisDevice`;
const pair = { privateKey: "priv", publicKey: "PUB" };
const old = () =>
	h.items.set(KEY, { data: JSON.stringify(pair), access: KeychainAccess.whenUnlocked });

beforeEach(() => {
	h.items.clear();
	h.lost.clear();
	h.failing.clear();
});

describe("secure storage", () => {
	it("writes an item for this device only", async () => {
		await secureStorage.set(KEY, pair);
		expect(h.items.get(BOUND)?.access).toBe(KeychainAccess.whenUnlockedThisDeviceOnly);
		expect(await secureStorage.get(KEY)).toEqual(pair);
	});

	it("moves an item written before, then removes the old copy", async () => {
		old();
		expect(await secureStorage.get(KEY)).toEqual(pair);
		expect(h.items.get(BOUND)).toEqual({
			data: JSON.stringify(pair),
			access: KeychainAccess.whenUnlockedThisDeviceOnly,
		});
		expect(h.items.has(KEY)).toBe(false);
	});

	it("keeps the old copy when the new one doesn't read back", async () => {
		old();
		h.lost.add(BOUND);
		expect(await secureStorage.get(KEY)).toEqual(pair);
		expect(h.items.get(KEY)?.data).toBe(JSON.stringify(pair));
	});

	it("keeps the old copy when the new one can't be written, and moves it on a later read", async () => {
		old();
		h.failing.add(BOUND);
		expect(await secureStorage.get(KEY)).toEqual(pair);
		expect(h.items.has(KEY)).toBe(true);

		h.failing.clear();
		expect(await secureStorage.get(KEY)).toEqual(pair);
		expect(h.items.has(KEY)).toBe(false);
		expect(h.items.get(BOUND)?.access).toBe(KeychainAccess.whenUnlockedThisDeviceOnly);
	});

	it("reads the device's own copy first", async () => {
		old();
		h.items.set(BOUND, { data: JSON.stringify({ ...pair, publicKey: "NEW" }) });
		expect(await secureStorage.get(KEY)).toEqual({ ...pair, publicKey: "NEW" });
	});

	it("reads nothing when there's nothing", async () => {
		expect(await secureStorage.get(KEY)).toBeNull();
		expect(h.items.size).toBe(0);
	});

	it("a write leaves no old copy behind", async () => {
		old();
		await secureStorage.set(KEY, { ...pair, publicKey: "NEW" });
		expect([...h.items.keys()]).toEqual([BOUND]);
	});

	it("removing takes both copies", async () => {
		old();
		await secureStorage.set(KEY, pair);
		old();
		await secureStorage.remove(KEY);
		expect(h.items.size).toBe(0);
	});
});
