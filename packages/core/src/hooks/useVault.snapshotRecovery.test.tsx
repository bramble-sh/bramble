/** @vitest-environment happy-dom */
// A vault whose entries won't open under the key its slots unwrap (issue #27) opens from the copy
// saved before the bad write, when that copy opens. This runs through the active vault's storage
// view, which once left out the snapshot read and so switched the recovery off. Only a key just
// taken from the file's own slot recovers: one held from before may be older than the file, and
// the copy it opens is then the older file.
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { Platform } from "../context/PlatformContext";
import { fill, passwordSlot, testVaultBlob } from "../test/vault-fixtures";
import { mountVault } from "../test/vault-harness";
import { bytesToBase64 } from "../util/bytes";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { browserBackend, setWebauthnBackend } from "../vault/webauthn-ceremony";
import {
	encodeVaultBlob,
	LEN_HMAC_SECRET_SALT,
	LEN_SLOT_ID,
	SLOT_KIND_RECOVERY,
	SLOT_KIND_WEBAUTHN,
	type Slot,
} from "../vault-format";

afterEach(() => {
	cleanup();
	setWebauthnBackend(browserBackend);
});

const CRED = new Uint8Array([7, 7, 7]);
/** A file with every kind of slot an unlock takes its key from. */
const vaultBytes = (entriesCiphertext: Uint8Array) => {
	const password = passwordSlot();
	const slots: Slot[] = [
		password,
		{
			...password,
			kind: SLOT_KIND_WEBAUTHN,
			slotId: fill(LEN_SLOT_ID, 0x11),
			credentialId: CRED,
			salt: fill(LEN_HMAC_SECRET_SALT, 0x21),
		},
		{ ...password, kind: SLOT_KIND_RECOVERY, slotId: fill(LEN_SLOT_ID, 0x12) },
	];
	return encodeVaultBlob({ ...testVaultBlob(entriesCiphertext), slots });
};

const hlc = { wall: 1, counter: 0, node: "n" };
const GOOD = new Uint8Array([2, 2]);
const PAYLOAD = JSON.stringify({
	entries: [{ id: "e1", wrappedDek: "w", dekIv: "d", ciphertext: "c1", iv: "i", hlc }],
	tombstones: [],
});

function platform(withBackup: boolean, { unlocked = true } = {}) {
	const files = { live: vaultBytes(new Uint8Array([1, 1])), bak: vaultBytes(GOOD) };
	const restores: (string | undefined)[] = [];
	const meta = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: "v1", label: "", createdAt: 1 }], activeId: "v1" }],
	]);
	const storage = {
		getMeta: async (k: string) => meta.get(k),
		setMeta: async (k: string, v: unknown) => void meta.set(k, v),
		removeMeta: async (k: string) => void meta.delete(k),
		hasVaultHandle: async () => true,
		readVaultBlob: async () => files.live,
		writeVaultBlob: async (b: Uint8Array) => {
			files.bak = files.live;
			files.live = b;
		},
		restoreVaultFromBackup: async (id?: string) => {
			restores.push(id);
			files.live = files.bak;
			return true;
		},
		...(withBackup ? { readVaultBackup: async () => files.bak } : {}),
		readQuarantine: async () => null,
		writeQuarantine: async () => {},
	};
	const p = {
		target: "chromium",
		storage,
		crypto: {
			isLocked: async () => !unlocked,
			onExternalLock: () => () => {},
			onExternalChange: () => () => {},
			unwrapVekPassword: async () => {
				unlocked = true;
				return true;
			},
			unlockWithVek: async () => {
				unlocked = true;
			},
			unwrapVekWebauthn: async () => {
				unlocked = true;
				return true;
			},
			decryptWithVek: async (_iv: string, ct: string) => {
				if (ct !== bytesToBase64(GOOD)) throw new Error("aead");
				return PAYLOAD;
			},
			decryptEntries: async (ps: unknown[]) => ps.map(() => '{"type":"login","name":"Kept"}'),
			lock: async () => {
				unlocked = false;
			},
		},
		biometric: {
			unlock: async () => "vek",
			isEnabled: async () => true,
			isAvailable: async () => ({ available: true }),
			disable: async () => {},
		},
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		shell: {
			setActiveVault: async () => {},
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
		},
		clipboard: {},
	} as unknown as Platform;
	return { platform: p, files, restores };
}

it("opens from the saved copy when the live file's entries won't open", async () => {
	const { platform: p, files, restores } = platform(true);
	const { actions, state } = mountVault(p);
	await waitFor(() => expect(actions().unlock).toBeTypeOf("function"));
	await actions().unlock("pw");
	await waitFor(() => expect(state().isLocked).toBe(false));
	expect(state().entries.map((e) => e.name)).toEqual(["Kept"]);
	expect(restores).toEqual(["v1"]);
	expect(files.live).toEqual(files.bak);
	// Never a silent swap: the vault says its last save may be missing.
	expect(state().restoredCopy).toBe(true);
});

it("opens from the saved copy after a security key's or the emergency code's unlock too", async () => {
	setWebauthnBackend({
		create: async () => {
			throw new Error("not here");
		},
		get: async () => ({ rawId: CRED, prfFirst: new Uint8Array(32).fill(1), uv: true }),
	});
	for (const open of [
		(a: ReturnType<ReturnType<typeof mountVault>["actions"]>) => a.unlockWithWebauthnKey(),
		(a: ReturnType<ReturnType<typeof mountVault>["actions"]>) =>
			a.unlockWithRecoveryCode("ABCD-EFGH-JKMN-PQRS"),
	]) {
		cleanup();
		const { platform: p, restores } = platform(true, { unlocked: false });
		const { actions, state } = mountVault(p);
		await waitFor(() => expect(actions().unlock).toBeTypeOf("function"));
		await open(actions());
		await waitFor(() => expect(state().isLocked).toBe(false));
		expect(state().entries.map((e) => e.name)).toEqual(["Kept"]);
		expect(restores).toEqual(["v1"]);
	}
});

it("touches nothing where the platform keeps no copy", async () => {
	const { platform: p, restores } = platform(false);
	const { actions, state } = mountVault(p);
	await waitFor(() => expect(actions().unlock).toBeTypeOf("function"));
	await expect(actions().unlock("pw")).rejects.toThrow();
	expect(state().isLocked).toBe(true);
	expect(restores).toEqual([]);
});

it("restores nothing for a biometric unlock, whose key may be from before a key change", async () => {
	const { platform: p, files, restores } = platform(true, { unlocked: false });
	const live = files.live;
	const { actions, state } = mountVault(p);
	await waitFor(() => expect(actions().unlockWithBiometric).toBeTypeOf("function"));
	await expect(actions().unlockWithBiometric(false)).rejects.toThrow(/out of date/);
	expect(state().isLocked).toBe(true);
	expect(restores).toEqual([]);
	expect(files.live).toBe(live);
	expect(state().restoredCopy).toBe(false);
});

it("restores nothing when a window reopens on the session's key", async () => {
	const { platform: p, files, restores } = platform(true);
	const live = files.live;
	const { state } = mountVault(p);
	await waitFor(() => expect(state().isLocked).toBe(true));
	expect(restores).toEqual([]);
	expect(files.live).toBe(live);
});
