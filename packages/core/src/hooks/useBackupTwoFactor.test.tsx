/** @vitest-environment happy-dom */
// Two-factor for backups through the hooks: turning it on, and what keeps a backup made with it
// opening with the vault's password of the day. The slots' own crypto is tested in
// clients/cli/src/session/two-factor-backup.integration.test.ts.

import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restoredSlotsKeyFor } from "../backup/restored";
import { backupProtection, keptSlotsKeyFor } from "../backup/two-factor";
import type { Platform } from "../context/PlatformContext";
import { clearOverrides, setOverride } from "../dev-flags";
import { fakeVaultCrypto } from "../test/fake-vault-crypto";
import { mountVault } from "../test/vault-harness";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import { keyFileText, makeKeyFileCode } from "../vault/key-file";
import type { VaultReauth } from "../vault/reauth";
import { UNLOCK_RP_ID } from "../vault/reserved-rp";
import { isFactorSetting } from "../vault/two-factor-records";
import { findTwoFactorSlots } from "../vault/two-factor-slot";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import {
	decodeVaultBlob,
	encodeVaultBlob,
	SLOT_KIND_PASSWORD,
	SLOT_KIND_RECOVERY,
	SLOT_KIND_TWO_FACTOR,
	type VaultBlob,
} from "../vault-format";
import { useSyncedSettings } from "./synced-settings";
import { useBackupTwoFactor } from "./useBackupTwoFactor";

const PW = "the password";
const NEW_PW = "another password";

type Asked = { rpId?: string; salt?: Uint8Array; exclude?: Uint8Array[] };
const key = vi.hoisted(() => ({
	made: 0,
	asked: [] as unknown[],
	/** What answers next. */
	next: {} as { roaming?: boolean; credentialId?: Uint8Array },
}));
vi.mock("../vault/webauthn-ceremony", async (importOriginal) => ({
	...(await importOriginal<typeof import("../vault/webauthn-ceremony")>()),
	createPrfCredential: async (_label: string, opts: Asked) => {
		key.made += 1;
		key.asked.push(opts);
		return {
			credentialId: new Uint8Array(20).fill(key.made),
			salt: opts.salt ?? new Uint8Array(32).fill(0x90),
			hmacSecret: new Uint8Array(32).fill(key.made),
			synced: false,
			uv: true,
			roaming: true,
			...key.next,
		};
	},
}));

beforeEach(() => setOverride("twoFactor", true));
afterEach(() => {
	cleanup();
	clearOverrides();
	vi.restoreAllMocks();
	key.made = 0;
	key.asked = [];
	key.next = {};
});

/** An open vault, and the hook beside it. */
async function device() {
	const crypto = fakeVaultCrypto();
	const meta = new Map<string, unknown>();
	const watching = new Map<string, () => void>();
	let file: Uint8Array | null = null;
	let backup: Uint8Array | null = null;
	const tell = (k: string) => watching.get(k)?.();
	const storage = {
		getMeta: async <T,>(k: string) => meta.get(k) as T | undefined,
		setMeta: async (k: string, v: unknown) => {
			meta.set(k, structuredClone(v));
			tell(k);
		},
		removeMeta: async (k: string) => {
			meta.delete(k);
			tell(k);
		},
		subscribeMeta: (k: string, told: () => void) => {
			watching.set(k, told);
			return () => watching.delete(k);
		},
		hasVaultHandle: async () => file !== null,
		readVaultBlob: async () => file!,
		writeVaultBlob: async (bytes: Uint8Array) => {
			backup = file;
			file = bytes;
		},
		readVaultBackup: async () => backup,
		restoreVaultFromBackup: async () => false,
		deleteVaultBlob: async () => {
			file = null;
		},
		readQuarantine: async () => null,
		writeQuarantine: async () => {},
	};
	const platform = {
		target: "chromium",
		storage,
		crypto,
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		shell: {
			resetSyncState: async () => {},
			setActiveVault: async () => {},
			getActiveVault: async () => null,
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
		},
		clipboard: {},
	} as unknown as Platform;
	const seen: {
		hook?: ReturnType<typeof useBackupTwoFactor>;
		settings?: ReturnType<typeof useSyncedSettings>["settings"];
	} = {};
	function Beside() {
		seen.hook = useBackupTwoFactor();
		seen.settings = useSyncedSettings().settings;
		return null;
	}
	const { actions, state } = mountVault(platform, <Beside />);
	await waitFor(() => expect(state().ready).toBe(true));
	let code = "";
	await act(async () => {
		code = (await actions().createVault(PW)).recoveryCode;
	});
	const id = (meta.get(VAULT_REGISTRY_KEY) as { vaults: { id: string }[] }).vaults[0]!.id;
	await waitFor(() => expect(seen.hook?.state).toBeTruthy());

	const d = {
		id,
		meta,
		crypto,
		emergencyCode: code,
		actions,
		state,
		two: () => seen.hook!.state!,
		hook: () => seen.hook!,
		settings: () => seen.settings ?? {},
		vault: () => decodeVaultBlob(file!),
		put: (vault: VaultBlob) => {
			file = encodeVaultBlob(vault);
		},
		/** The vault a backup made now would hold, or what it waits for. */
		backup: async () => {
			const p = backupProtection({ meta: storage, crypto }, id)!;
			return p.apply(d.vault(), await p.asked(seen.settings));
		},
		async addKeyFile(password = PW) {
			const made = await makeKeyFileCode();
			await act(() => d.hook().addKeyFile(password, made, keyFileText(made)));
			await waitFor(() => expect(d.two().on).toBe(true));
			return made;
		},
		/** Whether the backup opens with this password and a slot's own factor. */
		async opensWith(password: string): Promise<boolean[]> {
			const made = await d.backup();
			if (!("vault" in made) || !made.vault) throw new Error("no two-factor backup");
			return Promise.all(
				findTwoFactorSlots(made.vault).map(async (s) =>
					Boolean(await crypto.verifyTwoFactorPassword(password, bytesToBase64(s.payload))),
				),
			);
		},
	};
	return d;
}
type Device = Awaited<ReturnType<typeof device>>;

const kinds = (vault: VaultBlob) => vault.slots.map((s) => s.kind);
const refused = async (run: () => Promise<unknown>) => {
	let error: unknown;
	await act(async () => {
		error = await run().then(
			() => undefined,
			(e: unknown) => e,
		);
	});
	return error as Error & { reason?: string; trouble?: string };
};
const relock = async (d: Device, open: () => Promise<unknown>) => {
	await act(() => d.actions().lock());
	await act(async () => void (await open()));
	expect(d.state().isLocked).toBe(false);
};

describe("turning it on with a key file", () => {
	it("changes what a backup opens with, and not the vault", async () => {
		const d = await device();
		expect(d.two()).toEqual({ vaultHasIt: false, on: false, waiting: null, factors: [] });
		expect(await d.backup()).toEqual({ vault: null });
		const before = kinds(d.vault());

		await d.addKeyFile();
		expect(d.two().waiting).toBeNull();
		expect(d.two().factors.map((f) => f.factor.kind)).toEqual(["key-file"]);
		expect(d.hook().canAddKeyFile).toBe(false);
		const made = await d.backup();
		expect(kinds((made as { vault: VaultBlob }).vault)).toEqual([
			SLOT_KIND_RECOVERY,
			SLOT_KIND_TWO_FACTOR,
		]);
		expect(kinds(d.vault())).toEqual(before);
	});

	it("changes nothing for a wrong password or another file", async () => {
		const d = await device();
		const [code, other] = [await makeKeyFileCode(), await makeKeyFileCode()];
		const wrong = await refused(() => d.hook().addKeyFile("no", code, keyFileText(code)));
		expect(wrong.name).toBe("ReauthFailedError");
		const mixedUp = await refused(() => d.hook().addKeyFile(PW, code, keyFileText(other)));
		expect(mixedUp.reason).toBe("other-key-file");
		expect(d.two().on).toBe(false);
		expect(d.two().factors).toEqual([]);
		expect(d.meta.has(keptSlotsKeyFor(d.id))).toBe(false);
	});
});

describe("a security key for backups", () => {
	it("is made under the shared rpID, and the next one beside it", async () => {
		const d = await device();
		await act(() => d.hook().addSecurityKey(PW, "Blue key"));
		await waitFor(() => expect(d.two().factors).toHaveLength(1));
		await act(() => d.hook().addSecurityKey(PW, "Spare"));
		await waitFor(() => expect(d.two().factors).toHaveLength(2));
		const [first, second] = key.asked as Asked[];
		expect(first).toMatchObject({ rpId: UNLOCK_RP_ID, salt: undefined, exclude: [] });
		expect(second).toMatchObject({
			rpId: UNLOCK_RP_ID,
			salt: new Uint8Array(32).fill(0x90),
			exclude: [new Uint8Array(20).fill(1)],
		});
		expect(await d.opensWith(PW)).toEqual([true, true]);
	});

	it("isn't asked for a touch before the password is right", async () => {
		const d = await device();
		const wrong = await refused(() => d.hook().addSecurityKey("no", "Blue key"));
		expect(wrong.name).toBe("ReauthFailedError");
		expect(key.made).toBe(0);
	});

	it("has to be one that can be taken to another device", async () => {
		const d = await device();
		key.next = { roaming: false };
		expect((await refused(() => d.hook().addSecurityKey(PW, "Touch ID"))).trouble).toBe(
			"not-portable",
		);
		// Bramble Desktop's own: its secret is in the vault it would open.
		key.next = { credentialId: new Uint8Array([0x42, 0x52, 0x4d, 0x55, 1]) };
		expect((await refused(() => d.hook().addSecurityKey(PW, "Desktop"))).trouble).toBe(
			"not-portable",
		);
		expect(d.two()).toMatchObject({ on: false, factors: [] });
	});
});

describe("removing one, and off and on again", () => {
	it("stops the next backup taking the one removed", async () => {
		const d = await device();
		await act(() => d.hook().addSecurityKey(PW, "Blue key"));
		await d.addKeyFile();
		expect(await d.opensWith(PW)).toHaveLength(2);
		await act(() => d.hook().remove(d.two().factors[0]!.setting));
		await waitFor(() => expect(d.two().factors).toHaveLength(1));
		expect(await d.opensWith(PW)).toHaveLength(1);
	});

	it("asks who is there to change it, and takes the same factors when it's back on", async () => {
		const d = await device();
		await d.addKeyFile();
		const wrong = await refused(() => d.hook().turnOff({ password: "no" } as VaultReauth));
		expect(wrong.name).toBe("ReauthFailedError");
		expect(d.two().on).toBe(true);
		await act(() => d.hook().turnOff({ password: PW }));
		await waitFor(() => expect(d.two().on).toBe(false));
		expect(await d.backup()).toEqual({ vault: null });
		expect(d.two().factors).toHaveLength(1);
		const wrongOn = await refused(() => d.hook().turnOn("no"));
		expect(wrongOn.name).toBe("ReauthFailedError");
		expect(d.two().on).toBe(false);
		await act(() => d.hook().turnOn(PW));
		await waitFor(() => expect(d.two().on).toBe(true));
		expect(await d.opensWith(PW)).toEqual([true]);
	});
});

describe("the slots a backup is made with", () => {
	it("are made at an unlock with the password where another device turned it on", async () => {
		const d = await device();
		await d.addKeyFile();
		// As on a device that got only the settings.
		await act(async () => void d.meta.delete(keptSlotsKeyFor(d.id)));
		expect(await d.backup()).toEqual({ need: "password" });
		await relock(d, () => d.actions().unlock(PW));
		expect(await d.opensWith(PW)).toEqual([true]);
		await waitFor(() => expect(d.two().waiting).toBeNull());
	});

	it("follow a new master password", async () => {
		const d = await device();
		await d.addKeyFile();
		await act(async () => void (await d.actions().changeMasterPassword(NEW_PW, PW)));
		expect(await d.opensWith(NEW_PW)).toEqual([true]);
		expect(await d.opensWith(PW)).toEqual([false]);
	});

	it("wait for a new second factor after Rotate secret, which drops the old ones", async () => {
		const d = await device();
		await d.addKeyFile();
		await act(async () => void (await d.actions().rotateSecret(PW)));
		await waitFor(() => expect(d.two()).toMatchObject({ on: true, waiting: "factor" }));
		expect(d.two().factors).toEqual([]);
		// Not left there under the old key, for whoever has that.
		const records = Object.entries(d.settings()).filter(([name]) => isFactorSetting(name));
		expect(records.map(([, { value }]) => value)).toEqual([null]);
		expect(await d.backup()).toEqual({ need: "factor" });
		await d.addKeyFile();
		expect(await d.opensWith(PW)).toEqual([true]);
	});

	it("are made with the new master password after Rotate secret with one", async () => {
		const d = await device();
		await d.addKeyFile();
		await act(async () => void (await d.actions().rotateSecret(PW, NEW_PW)));
		await waitFor(() => expect(d.two()).toMatchObject({ on: true, waiting: "factor" }));
		await d.addKeyFile(NEW_PW);
		expect(await d.opensWith(NEW_PW)).toEqual([true]);
		expect(await d.opensWith(PW)).toEqual([false]);
	});

	it("go with the vault", async () => {
		const d = await device();
		await d.addKeyFile();
		d.meta.set(restoredSlotsKeyFor(d.id), "[]");
		expect(d.meta.has(keptSlotsKeyFor(d.id))).toBe(true);
		await act(async () => void (await d.actions().deleteVault({ password: PW })));
		expect(d.meta.has(keptSlotsKeyFor(d.id))).toBe(false);
		expect(d.meta.has(restoredSlotsKeyFor(d.id))).toBe(false);
	});
});

describe("a vault restored from such a backup", () => {
	/** The backup's file in the vault's place, as a restore leaves it. */
	async function restored(change?: (d: Device) => Promise<unknown>) {
		const d = await device();
		const code = await d.addKeyFile();
		const { slots } = ((await d.backup()) as { vault: VaultBlob }).vault;
		await act(async () => void (await change?.(d)));
		const vault = { ...d.vault(), slots };
		await act(() => d.actions().lock());
		const factors = findTwoFactorSlots(vault).map(
			() => `3:${bytesToBase64(new TextEncoder().encode(code.slice(0, 4)))}`,
		);
		d.put(vault);
		d.meta.set(restoredSlotsKeyFor(d.id), JSON.stringify(factors));
		d.meta.delete(keptSlotsKeyFor(d.id));
		return { d, code };
	}

	it("opens with its password alone again after the first unlock with both", async () => {
		const { d, code } = await restored();
		await act(async () => {
			await d.actions().unlock(PW, undefined, { kind: "key-file", text: keyFileText(code) });
		});
		expect(kinds(d.vault())).toEqual([SLOT_KIND_PASSWORD, SLOT_KIND_RECOVERY]);
		expect(d.meta.has(restoredSlotsKeyFor(d.id))).toBe(false);
		// Its backups still need both.
		expect(await d.opensWith(PW)).toEqual([true]);
		await relock(d, () => d.actions().unlock(PW));
	});

	it("goes on asking for both unless this device's note and the vault both say otherwise", async () => {
		const both = async ({ d, code }: Awaited<ReturnType<typeof restored>>) => {
			await act(async () => {
				await d.actions().unlock(PW, undefined, { kind: "key-file", text: keyFileText(code) });
			});
			return kinds(d.vault());
		};
		const asksForBoth = [SLOT_KIND_RECOVERY, SLOT_KIND_TWO_FACTOR];
		const otherNote = await restored();
		otherNote.d.meta.set(restoredSlotsKeyFor(otherNote.d.id), JSON.stringify(["3:other"]));
		expect(await both(otherNote)).toEqual(asksForBoth);
		cleanup();
		const notItsBackups = await restored((d) => d.hook().turnOff({ password: PW }));
		expect(await both(notItsBackups)).toEqual(asksForBoth);
	});

	it("goes on asking for both when its key changed while the slot was made", async () => {
		const { d, code } = await restored();
		const { openPortableVault } = d.crypto;
		const proving = vi
			.spyOn(d.crypto, "openPortableVault")
			.mockImplementationOnce(async (input) => {
				const proved = await openPortableVault!(input);
				// Another window's change, written before this one gets to write.
				await d.crypto.rotateVek();
				const { iv, ciphertext } = await d.crypto.encryptWithVek('{"entries":[],"tombstones":[]}');
				d.put({
					...d.vault(),
					entriesIv: base64ToBytes(iv),
					entriesCiphertext: base64ToBytes(ciphertext),
				});
				return proved;
			});
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		await act(async () => {
			await d.actions().unlock(PW, undefined, { kind: "key-file", text: keyFileText(code) });
		});
		expect(proving).toHaveBeenCalled();
		expect(warned).toHaveBeenCalled();
		expect(kinds(d.vault())).toEqual([SLOT_KIND_RECOVERY, SLOT_KIND_TWO_FACTOR]);
		expect(d.meta.has(restoredSlotsKeyFor(d.id))).toBe(true);
	});

	it("does after the emergency code and a new password too", async () => {
		const { d } = await restored();
		await act(async () => void (await d.actions().unlockWithRecoveryCode(d.emergencyCode)));
		expect(kinds(d.vault())).toEqual([SLOT_KIND_RECOVERY, SLOT_KIND_TWO_FACTOR]);
		await act(async () => void (await d.actions().changeMasterPassword(NEW_PW)));
		expect(kinds(d.vault())).toEqual([SLOT_KIND_PASSWORD, SLOT_KIND_RECOVERY]);
		expect(await d.opensWith(NEW_PW)).toEqual([true]);
	});
});

it("is not there with the feature off", async () => {
	const d = await device();
	await d.addKeyFile();
	act(() => setOverride("twoFactor", false));
	await waitFor(() => expect(d.hook().state).toBeNull());
});
