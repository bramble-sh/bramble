import { zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import type { CryptoAdapter } from "../adapters/crypto";
import type { FileAdapter } from "../adapters/files";
import { memoryBlobStore, sha256Hex } from "../test/memory-blob-store";
import {
	fileRecord,
	fill,
	passwordSlot,
	securityKeySlot,
	testVaultBlob,
	testVaultBytes,
	twoFactorSlot,
} from "../test/vault-fixtures";
import { SecondFactorError } from "../vault/two-factor";
import {
	encodeVaultBlob,
	LEN_HMAC_SECRET_SALT,
	LEN_IV,
	LEN_SLOT_ID,
	LEN_VERIFIER,
	LEN_WRAP_IV,
	LEN_WRAPPED_VEK,
	SLOT_KIND_RECOVERY,
	SLOT_KIND_WEBAUTHN,
	type VaultBlob,
} from "../vault-format";
import { VAULT_ENTRY } from "./archive";
import {
	checkBackupKey,
	commitRestore,
	fileSource,
	readPickedBackup as readSource,
} from "./restore";
import { bytesSource } from "./zip";

const readPickedBackup = (bytes: Uint8Array) => readSource(bytesSource(bytes));

const stored = (bytes: Uint8Array) => [bytes, { level: 0 as const }] as [Uint8Array, { level: 0 }];

type OpenInput = Parameters<NonNullable<CryptoAdapter["openPortableVault"]>>[0];

const PW = { password: "pw" };
const readKeyFile = vi.fn(async () => ({
	found: "not-a-key-file" as const,
	keyId: "",
	secret: "",
}));

const passwordVault = () => testVaultBytes(fill(20, 7));

async function archiveWith(attachments: Uint8Array[]) {
	const vault = passwordVault();
	const files: Record<string, [Uint8Array, { level: 0 }]> = { [VAULT_ENTRY]: stored(vault) };
	const hashes: string[] = [];
	for (const a of attachments) {
		const hash = await sha256Hex(a);
		hashes.push(hash);
		files[`blobs/${hash}`] = stored(a);
	}
	return { vault, hashes, bytes: zipSync(files) };
}

describe("readPickedBackup", () => {
	it("takes a plain vault backup as it always has", async () => {
		const vault = passwordVault();
		const read = await readPickedBackup(vault);
		if (!read.ok) throw new Error(read.reason);
		expect(read.picked.vault).toEqual(vault);
		expect(read.picked.attachments).toEqual([]);
	});

	// The restored vault is the archive's INNER vault, never the archive's own bytes.
	it("takes an archive, keeping its vault and its attachments apart", async () => {
		const { vault, hashes, bytes } = await archiveWith([fill(30, 1), fill(40, 2)]);
		const read = await readPickedBackup(bytes);
		if (!read.ok) throw new Error(read.reason);
		expect(read.picked.vault).toEqual(vault);
		expect(read.picked.attachments.map((a) => a.hash).sort()).toEqual([...hashes].sort());
	});

	it("names each way a file can fail to be a restorable backup", async () => {
		expect(await readPickedBackup(new Uint8Array([1, 2, 3]))).toEqual({
			ok: false,
			reason: "not-a-backup",
		});
		expect(await readPickedBackup(zipSync({ "notes.txt": stored(fill(4, 1)) }))).toEqual({
			ok: false,
			reason: "damaged",
		});
		const keyOnly = encodeVaultBlob({
			slots: [
				{
					kind: SLOT_KIND_WEBAUTHN,
					slotId: fill(LEN_SLOT_ID, 1),
					credentialId: fill(8, 2),
					salt: fill(LEN_HMAC_SECRET_SALT, 3),
					verifier: fill(LEN_VERIFIER, 4),
					wrapIv: fill(LEN_WRAP_IV, 5),
					wrappedVek: fill(LEN_WRAPPED_VEK, 6),
				},
			],
			entriesIv: fill(LEN_IV, 6),
			entriesCiphertext: fill(20, 7),
		});
		expect(await readPickedBackup(keyOnly)).toEqual({ ok: false, reason: "no-way-in" });
	});

	// No size limit: a picked file is read a slice at a time, the attachments only at restore.
	it("reads a picked file in slices, never whole", async () => {
		const { vault, bytes } = await archiveWith([fill(30, 1), fill(2 * 1024 * 1024, 2)]);
		const file = new Blob([bytes as BlobPart]);
		const slice = vi.spyOn(file, "slice");
		const read = await readSource(fileSource(file));
		if (!read.ok) throw new Error(read.reason);
		expect(read.picked.vault).toEqual(vault);
		for (const call of slice.mock.calls) {
			expect((call[1] as number) - (call[0] as number)).toBeLessThan(bytes.length);
		}
	});
});

describe("commitRestore", () => {
	function deps(opts: { hasVault: boolean; files?: FileAdapter }) {
		const calls: string[] = [];
		const { store } = memoryBlobStore();
		const files: FileAdapter = opts.files ?? {
			forVault: (id) => {
				calls.push(`files:${id}`);
				return {
					blobs: {
						...store,
						receive: async (hash) => {
							calls.push("receive");
							return store.receive(hash);
						},
					},
					sealer: {} as never,
				};
			},
			deleteVault: async () => {},
		};
		return {
			calls,
			store,
			deps: {
				hasVault: opts.hasVault,
				createRecord: vi.fn(async (label?: string) => {
					calls.push(`record:${label ?? ""}`);
					return "new-id";
				}),
				writeVaultBlob: vi.fn(async (_b: Uint8Array, id: string) => {
					calls.push(`write:${id}`);
				}),
				meta: { setMeta: async () => void calls.push("noted") },
				files,
				resetSyncState: vi.fn(async () => {
					calls.push("reset");
				}),
				unlock: vi.fn(async (id: string) => {
					calls.push(`unlock:${id}`);
				}),
			},
		};
	}

	// The order is the point: the vault is written and its attachments stored BEFORE the unlock,
	// so the restored vault never opens with its files missing.
	it("fills the first vault: record, vault, attachments, then the unlock", async () => {
		const { bytes } = await archiveWith([fill(30, 1)]);
		const read = await readPickedBackup(bytes);
		if (!read.ok) throw new Error(read.reason);
		const h = deps({ hasVault: false });

		const outcome = await commitRestore(h.deps, read.picked);
		expect(h.calls).toEqual([
			"record:",
			"write:new-id",
			"files:new-id",
			"receive",
			"reset",
			"unlock:new-id",
		]);
		expect(outcome).toEqual({ addedNew: false, restored: 1, rejected: 0, unstorable: 0 });
	});

	it("adds a new vault, left locked, when one already exists", async () => {
		const { bytes } = await archiveWith([fill(30, 1)]);
		const read = await readPickedBackup(bytes);
		if (!read.ok) throw new Error(read.reason);
		const h = deps({ hasVault: true });

		const outcome = await commitRestore(h.deps, read.picked, "  From backup  ");
		expect(h.calls).toEqual(["record:From backup", "write:new-id", "files:new-id", "receive"]);
		expect(h.deps.unlock).not.toHaveBeenCalled();
		expect(outcome.addedNew).toBe(true);
	});

	// The vault is written from the archive's inner vault, not the archive file.
	it("writes the inner vault, byte for byte", async () => {
		const { vault, bytes } = await archiveWith([fill(30, 1)]);
		const read = await readPickedBackup(bytes);
		if (!read.ok) throw new Error(read.reason);
		const h = deps({ hasVault: true });
		await commitRestore(h.deps, read.picked);
		expect(h.deps.writeVaultBlob).toHaveBeenCalledWith(vault, "new-id");
	});

	it("counts attachments it cannot store on a platform without attachment storage", async () => {
		const { bytes } = await archiveWith([fill(30, 1), fill(40, 2)]);
		const read = await readPickedBackup(bytes);
		if (!read.ok) throw new Error(read.reason);
		const h = deps({ hasVault: true });
		const outcome = await commitRestore({ ...h.deps, files: undefined }, read.picked);
		expect(outcome).toEqual({ addedNew: true, restored: 0, rejected: 0, unstorable: 2 });
	});

	it("does nothing with attachments for a plain vault backup", async () => {
		const read = await readPickedBackup(passwordVault());
		if (!read.ok) throw new Error(read.reason);
		const h = deps({ hasVault: true });
		const outcome = await commitRestore(h.deps, read.picked);
		expect(h.calls).not.toContain("receive");
		expect(outcome).toEqual({ addedNew: true, restored: 0, rejected: 0, unstorable: 0 });
	});
});

// A backup made while its vault was locked carries what a cached list named. The restore is where a
// short one has to show, because its vault still lists every file.
describe("checkBackupKey", () => {
	const listing = (hashes: string[]) =>
		JSON.stringify({
			entries: [],
			tombstones: [],
			files: hashes.map((hash, i) => fileRecord({ id: `f${i}`, hash })),
		});

	async function picked(carried: Uint8Array[]) {
		const archive = await archiveWith(carried);
		const read = await readPickedBackup(archive.bytes);
		if (!read.ok) throw new Error(read.reason);
		return { picked: read.picked, hashes: archive.hashes };
	}

	it("counts what the vault lists and the backup doesn't carry", async () => {
		const { picked: p, hashes } = await picked([fill(8, 1)]);
		const crypto = {
			openPortableVault: vi.fn(async () => listing([...hashes, "b".repeat(64), "c".repeat(64)])),
			verifyPasswordSlot: vi.fn(async () => true),
			readKeyFile,
		};
		expect(await checkBackupKey(crypto, p, PW)).toEqual({ notCarried: 2 });
		expect(crypto.verifyPasswordSlot).not.toHaveBeenCalled();
	});

	it("counts nothing for a whole backup", async () => {
		const { picked: p, hashes } = await picked([fill(8, 1), fill(8, 2)]);
		const crypto = {
			openPortableVault: vi.fn(async () => listing(hashes)),
			verifyPasswordSlot: vi.fn(async () => true),
			readKeyFile,
		};
		expect(await checkBackupKey(crypto, p, PW)).toEqual({ notCarried: 0 });
	});

	it("refuses a wrong password", async () => {
		const { picked: p } = await picked([]);
		const crypto = {
			openPortableVault: vi.fn(async () => null),
			verifyPasswordSlot: vi.fn(async () => true),
			readKeyFile,
		};
		expect(await checkBackupKey(crypto, p, PW)).toBe(false);
	});

	it("only checks the password where the vault won't open this way", async () => {
		const { picked: p } = await picked([]);
		expect(
			await checkBackupKey({ verifyPasswordSlot: vi.fn(async () => true), readKeyFile }, p, PW),
		).toEqual({ notCarried: null });
		expect(
			await checkBackupKey({ verifyPasswordSlot: vi.fn(async () => false), readKeyFile }, p, PW),
		).toBe(false);
		const failing = {
			openPortableVault: vi.fn(async () => {
				throw new Error("not available");
			}),
			verifyPasswordSlot: vi.fn(async () => true),
			readKeyFile,
		};
		expect(await checkBackupKey(failing, p, PW)).toEqual({ notCarried: null });
		const unreadable = {
			openPortableVault: vi.fn(async () => "not a vault"),
			verifyPasswordSlot: vi.fn(async () => true),
			readKeyFile,
		};
		expect(await checkBackupKey(unreadable, p, PW)).toEqual({ notCarried: null });
	});
});

describe("what opens a backup", () => {
	const recovery = (base: number) => ({
		...passwordSlot(),
		kind: SLOT_KIND_RECOVERY as typeof SLOT_KIND_RECOVERY,
		slotId: fill(LEN_SLOT_ID, base),
	});
	const keyFile = twoFactorSlot(3, new TextEncoder().encode("7K2M"));

	async function pickedWith(slots: VaultBlob["slots"]) {
		const read = await readPickedBackup(encodeVaultBlob({ ...testVaultBlob(fill(20, 7)), slots }));
		if (!read.ok) throw new Error(read.reason);
		return read.picked;
	}
	const cryptoOf = (open: (input: OpenInput) => string | null) => ({
		openPortableVault: vi.fn(async (input: OpenInput) => open(input)),
		verifyPasswordSlot: vi.fn(async () => true),
		readKeyFile: vi.fn(async () => ({ found: "ok" as const, keyId: "7K2M", secret: "c2VjcmV0" })),
	});
	const LISTING = JSON.stringify({ entries: [], tombstones: [] });

	it("says what each backup asks for", async () => {
		expect((await pickedWith([passwordSlot()])).asks).toEqual({
			password: true,
			secondFactors: null,
			emergencyCode: false,
		});
		expect((await pickedWith([keyFile, recovery(1)])).asks).toEqual({
			password: true,
			secondFactors: { keyFile: true, securityKey: false },
			emergencyCode: true,
		});
		// A key under an rpID only the file names is never asked for.
		const elsewhere = securityKeySlot("cred", { rpId: "example.com" });
		expect((await pickedWith([elsewhere])).asks.secondFactors).toEqual({
			keyFile: false,
			securityKey: false,
		});
		// The password alone is enough where an older Bramble put its slot back.
		expect((await pickedWith([passwordSlot(), keyFile])).asks.secondFactors).toBeNull();
	});

	it("opens with the emergency code, as its slot takes it, whichever slot it is for", async () => {
		const p = await pickedWith([passwordSlot(), recovery(1), recovery(2)]);
		const second = btoa(String.fromCharCode(...fill(LEN_SLOT_ID, 2)));
		const crypto = cryptoOf(({ file }) => (file.slotId === second ? LISTING : null));
		expect(await checkBackupKey(crypto, p, { emergencyCode: "abcd-efgh ijkl" })).toEqual({
			notCarried: 0,
		});
		expect(crypto.openPortableVault.mock.calls.map(([i]) => i.password)).toEqual([
			"ABCDEFGH1JK1",
			"ABCDEFGH1JK1",
		]);
	});

	it("turns down a wrong emergency code", async () => {
		const p = await pickedWith([passwordSlot(), recovery(1)]);
		const crypto = cryptoOf(() => null);
		expect(await checkBackupKey(crypto, p, { emergencyCode: "WRONG" })).toBe(false);
		expect(crypto.openPortableVault).toHaveBeenCalledOnce();
	});

	it("opens with both halves, and keeps the second for the unlock that follows", async () => {
		const p = await pickedWith([keyFile, recovery(1)]);
		const crypto = cryptoOf(({ file }) => (file.twoFactor ? LISTING : null));
		const got = await checkBackupKey(crypto, p, {
			password: "pw",
			factor: { kind: "key-file", text: "the file" },
		});
		expect(got).toEqual({
			notCarried: 0,
			held: { kind: "held", payloadB64: expect.any(String), secretB64: "c2VjcmV0" },
		});
		expect(crypto.verifyPasswordSlot).not.toHaveBeenCalled();
	});

	it("doesn't take the password alone", async () => {
		const crypto = cryptoOf(() => LISTING);
		expect(await checkBackupKey(crypto, await pickedWith([keyFile]), PW)).toBe(false);
		expect(crypto.openPortableVault).not.toHaveBeenCalled();
	});

	it("says a second factor holds a key the vault no longer uses", async () => {
		const crypto = cryptoOf(() => {
			throw new Error("aes decrypt: aead::Error");
		});
		const err = await checkBackupKey(crypto, await pickedWith([keyFile]), {
			password: "pw",
			factor: { kind: "key-file", text: "the file" },
		}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(SecondFactorError);
		expect((err as SecondFactorError).reason).toBe("out-of-date");
	});
});
