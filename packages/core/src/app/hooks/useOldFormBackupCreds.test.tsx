/** @vitest-environment happy-dom */
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type BackupTargetConfig,
	backupTargetsKeyFor,
	MOVED_CREDS_ERROR,
	sealedSecrets,
} from "../../backup/config";
import { resealedKey } from "../../backup/old-form-creds";
import { type SyncedSettingsAccess, SyncedSettingsContext } from "../../hooks/synced-settings";
import { useOldFormBackupCreds } from "./useOldFormBackupCreds";

// Credentials sealed before their target's address went in with them are sealed again with it
// while the vault is open, once: a copy of the old form put back after that is refused.

const h = vi.hoisted(() => ({
	store: new Map<string, unknown>(),
	vaults: [{ id: "v1" }] as { id: string }[],
	opens: new Set<string>(),
	plaintext: "",
	sealed: [] as string[],
}));

const keyOf = (vaultId: string | null) => ({
	decryptWithVek: async (_iv: string, ct: string) => {
		if (vaultId !== "v1") throw new Error("vault is locked");
		if (!h.opens.has(ct)) throw new Error("aead::Error");
		return h.plaintext;
	},
	encryptWithVek: async (plaintext: string) => {
		if (vaultId !== "v1") throw new Error("vault is locked");
		h.sealed.push(plaintext);
		return { iv: "IV2", ciphertext: "CT2" };
	},
});
vi.mock("../../context/PlatformContext", () => ({
	usePlatform: () => ({
		storage: {
			getMeta: async (k: string) => h.store.get(k),
			setMeta: async (k: string, v: unknown) => void h.store.set(k, v),
		},
		// A key per vault, as phones and the desktop hold them: a call that names none finds it locked.
		crypto: {
			...keyOf(null),
			withVault: keyOf,
		},
	}),
}));
vi.mock("../../hooks/useVaultRegistry", () => ({
	useVaultRegistry: () => ({ vaults: h.vaults, activeId: "v1" }),
}));

const SECRETS = { username: "alice", password: "app-password" };
const OLD = { iv: "IV", ciphertext: "CT" };
const target: BackupTargetConfig = {
	id: "t1",
	providerId: "nextcloud",
	provider: "webdav",
	serverUrl: "https://cloud.example.com/dav/",
	frequency: "daily",
	keep: 30,
	creds: OLD,
};

beforeEach(() => {
	h.store.clear();
	h.vaults = [{ id: "v1" }];
	h.opens = new Set(["CT"]);
	h.plaintext = JSON.stringify(SECRETS);
	h.sealed = [];
});
afterEach(cleanup);

function Bind() {
	useOldFormBackupCreds();
	return null;
}

function mount(settings: Record<string, unknown> = {}, ready = true) {
	const recorded = new Map<string, unknown>();
	const access: SyncedSettingsAccess = {
		settings: Object.fromEntries(
			Object.entries(settings).map(([k, value]) => [
				k,
				{ value, hlc: { wall: 1, counter: 0, node: "n" } },
			]),
		),
		ready,
		set: async (k, v) => void recorded.set(k, v),
	};
	render(
		<SyncedSettingsContext.Provider value={access}>
			<Bind />
		</SyncedSettingsContext.Provider>,
	);
	return recorded;
}

const listOf = (vaultId = "v1") =>
	h.store.get(backupTargetsKeyFor(vaultId)) as BackupTargetConfig[];

describe("useOldFormBackupCreds", () => {
	it("seals them again with the target's address, and records that it did", async () => {
		h.store.set(backupTargetsKeyFor("v1"), [target]);
		const key = await resealedKey(OLD);
		const recorded = mount();
		await waitFor(() => expect(recorded.get(key)).toBe(true));
		expect(h.sealed.map((p) => JSON.parse(p))).toEqual([
			JSON.parse(sealedSecrets(SECRETS, target)),
		]);
		expect(listOf()[0]?.creds).toEqual({ iv: "IV2", ciphertext: "CT2" });
		expect(listOf()[0]?.lastError).toBeUndefined();
	});

	it("refuses a copy put back after that", async () => {
		h.store.set(backupTargetsKeyFor("v1"), [target]);
		mount({ [await resealedKey(OLD)]: true });
		await waitFor(() => expect(listOf()[0]?.lastError).toBe(MOVED_CREDS_ERROR));
		expect(listOf()[0]?.creds).toEqual(OLD);
		expect(h.sealed).toEqual([]);
	});

	it("seals the old form under this vault's key in another vault's list", async () => {
		h.vaults = [{ id: "v1" }, { id: "v2" }];
		h.store.set(backupTargetsKeyFor("v2"), [target]);
		mount();
		await waitFor(() => expect(listOf("v2")[0]?.creds).toEqual({ iv: "IV2", ciphertext: "CT2" }));
	});

	it("leaves credentials this vault's key doesn't open, and ones already with their address", async () => {
		const other = { ...target, id: "t2", creds: { iv: "IV", ciphertext: "OTHER" } };
		h.store.set(backupTargetsKeyFor("v1"), [other]);
		h.plaintext = sealedSecrets(SECRETS, target);
		const recorded = mount();
		await new Promise((r) => setTimeout(r, 20));
		expect(listOf()).toEqual([other]);
		h.opens.add("OTHER");
		cleanup();
		mount();
		await new Promise((r) => setTimeout(r, 20));
		expect(listOf()).toEqual([other]);
		expect(h.sealed).toEqual([]);
		expect(recorded.size).toBe(0);
	});

	it("waits for the vault to open", async () => {
		h.store.set(backupTargetsKeyFor("v1"), [target]);
		mount({}, false);
		await new Promise((r) => setTimeout(r, 20));
		expect(listOf()[0]?.creds).toEqual(OLD);
	});

	it("keeps credentials edited meanwhile over the ones it sealed", async () => {
		const edited = { ...target, creds: { iv: "IV3", ciphertext: "CT3" } };
		h.store.set(backupTargetsKeyFor("v1"), [target]);
		let reads = 0;
		const getMeta = h.store.get.bind(h.store);
		h.store.get = (k: string) =>
			k === backupTargetsKeyFor("v1") && ++reads === 2 ? [edited] : getMeta(k);
		mount();
		await waitFor(() => expect(reads).toBeGreaterThanOrEqual(2));
		await new Promise((r) => setTimeout(r, 20));
		h.store.get = getMeta;
		expect(listOf()[0]?.creds).toEqual(edited.creds);
	});
});
