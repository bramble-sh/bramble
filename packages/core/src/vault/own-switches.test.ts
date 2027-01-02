import { beforeEach, describe, expect, it } from "vitest";
import {
	anySwitchOn,
	carrySwitchesToVaults,
	OWN_SWITCHES,
	ownSwitch,
	PREF_AUTOFILL_QUICKTYPE,
	PREF_BREACH_CHECK,
	PREF_COPY_TOTP_ON_FILL,
	readSwitch,
} from "./own-switches";
import { VAULT_REGISTRY_KEY } from "./vault-registry";

const store = new Map<string, unknown>();
const storage = {
	getMeta: async <T>(k: string) => store.get(k) as T | undefined,
	setMeta: async (k: string, v: unknown) => void store.set(k, v),
	removeMeta: async (k: string) => void store.delete(k),
};
const vaults = (...ids: string[]) =>
	store.set(VAULT_REGISTRY_KEY, {
		vaults: ids.map((id, i) => ({ id, label: id, createdAt: i + 1 })),
	});

beforeEach(() => store.clear());

describe("carrySwitchesToVaults", () => {
	it("gives every vault here what the device had, then forgets it", async () => {
		vaults("a", "b");
		store.set(PREF_BREACH_CHECK, true);
		store.set(PREF_COPY_TOTP_ON_FILL, true);
		await carrySwitchesToVaults(storage);
		for (const id of ["a", "b"]) {
			expect(await readSwitch(storage, PREF_BREACH_CHECK, id)).toBe(true);
			expect(await readSwitch(storage, PREF_COPY_TOTP_ON_FILL, id)).toBe(true);
			expect(await readSwitch(storage, PREF_AUTOFILL_QUICKTYPE, id)).toBe(false);
		}
		for (const key of OWN_SWITCHES) expect(store.has(key)).toBe(false);
	});

	it("reaches a vault that is off the lists", async () => {
		store.set(VAULT_REGISTRY_KEY, {
			vaults: [
				{ id: "a", label: "", createdAt: 1 },
				{ id: "old", label: "", createdAt: 2, hidden: { blobHash: "h", into: "a", at: 3 } },
			],
		});
		store.set(PREF_BREACH_CHECK, true);
		await carrySwitchesToVaults(storage);
		expect(await readSwitch(storage, PREF_BREACH_CHECK, "old")).toBe(true);
	});

	it("leaves a vault made later with them off", async () => {
		vaults("a");
		store.set(PREF_BREACH_CHECK, true);
		await carrySwitchesToVaults(storage);
		vaults("a", "new");
		await carrySwitchesToVaults(storage);
		expect(await readSwitch(storage, PREF_BREACH_CHECK, "new")).toBe(false);
	});

	it("keeps what a vault already chose for itself", async () => {
		vaults("a", "b");
		store.set(PREF_BREACH_CHECK, true);
		store.set(`${PREF_BREACH_CHECK}:a`, false);
		await carrySwitchesToVaults(storage);
		expect(await readSwitch(storage, PREF_BREACH_CHECK, "a")).toBe(false);
		expect(await readSwitch(storage, PREF_BREACH_CHECK, "b")).toBe(true);
	});

	it("waits while no vault is known, or the list can't be read", async () => {
		store.set(PREF_BREACH_CHECK, true);
		await carrySwitchesToVaults(storage);
		store.set(VAULT_REGISTRY_KEY, "junk");
		await carrySwitchesToVaults(storage);
		expect(store.get(PREF_BREACH_CHECK)).toBe(true);
	});

	it("forgets nothing when a write fails", async () => {
		vaults("a");
		store.set(PREF_BREACH_CHECK, true);
		const full = {
			...storage,
			setMeta: async () => {
				throw new Error("storage is full");
			},
		};
		await expect(carrySwitchesToVaults(full)).rejects.toThrow();
		expect(store.get(PREF_BREACH_CHECK)).toBe(true);
	});
});

describe("reading a switch", () => {
	it("goes by the vault's own, else the device's from before, else off", () => {
		expect(ownSwitch(false, true)).toBe(false);
		expect(ownSwitch(true, false)).toBe(true);
		expect(ownSwitch(undefined, true)).toBe(true);
		expect(ownSwitch(undefined, undefined)).toBe(false);
		expect(ownSwitch("yes", "yes")).toBe(false);
	});

	it("says whether any vault here has it on", async () => {
		vaults("a", "b");
		expect(await anySwitchOn(storage, PREF_AUTOFILL_QUICKTYPE)).toBe(false);
		store.set(`${PREF_AUTOFILL_QUICKTYPE}:b`, true);
		expect(await anySwitchOn(storage, PREF_AUTOFILL_QUICKTYPE)).toBe(true);
	});
});
