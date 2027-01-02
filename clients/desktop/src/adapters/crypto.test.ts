import { buildCryptoAdapter } from "@core/adapters/crypto-wasm";
import { fileRecord } from "@core/test/vault-fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The KeePass export's marshalling: each attachment goes by its address in the store, never as
// bytes, and the database comes back as a path the shell copies out.

const h = vi.hoisted(() => ({
	calls: [] as { cmd: string; args: unknown }[],
	replies: {} as Record<string, unknown>,
}));

vi.mock("@tauri-apps/api/core", () => ({
	invoke: async (cmd: string, args: unknown) => {
		h.calls.push({ cmd, args });
		return h.replies[cmd];
	},
}));

const { cryptoFor, desktopCrypto } = await import("./crypto");
const { closed, onExternalLock, onExternalUnlock, onVaultClosed, onVaultStateChange } =
	await import("./vault-session");

const VAULT = "11111111-2222-4333-8444-555555555555";

beforeEach(() => {
	h.calls = [];
	h.replies = {};
});

// The shell unpacks a KeePass import's attachments and keeps their paths: the sealer gets grants.
describe("desktop KeePass import", () => {
	it("hands the sealer each attachment as a grant, never a path", async () => {
		h.replies.crypto_open_kdbx = {
			entries: [],
			attachments: [{ token: "r1", size: 12 }],
			dir: "/cache/open/kdbx-1",
		};
		const opened = await desktopCrypto.openKdbx({
			file: new Uint8Array([1]),
			password: "pw",
		} as never);
		expect(opened.attachments).toEqual([
			{ source: { kind: "granted", token: "r1", size: 12 }, size: 12 },
		]);
	});
});

describe("desktop KeePass export", () => {
	it("hands the shell addresses, and gets back a file it can copy and discard", async () => {
		const record = fileRecord({ hash: "a".repeat(64) });
		h.replies.files_save_kdbx = {
			path: "/cache/open/kdbx-1/out.kdbx",
			size: 2048,
			dir: "/cache/open/kdbx-1",
		};
		h.replies.files_read_kdbx = new Uint8Array([3, 217]).buffer;

		const saved = await desktopCrypto.saveKdbx?.({
			vaultId: VAULT,
			name: "out.kdbx",
			entries: [{ strings: [] }],
			password: "pw",
			files: [{ entry: 0, record, name: "scan.pdf" }],
		});

		expect(h.calls[0]).toEqual({
			cmd: "files_save_kdbx",
			args: {
				vaultId: VAULT,
				name: "out.kdbx",
				entries: [{ strings: [] }],
				password: "pw",
				files: [
					{
						entry: 0,
						name: "scan.pdf",
						hash: record.hash,
						size: record.size,
						wrappedFek: record.wrappedFek,
						fekIv: record.fekIv,
						noncePrefix: record.noncePrefix,
					},
				],
			},
		});
		expect(saved?.size).toBe(2048);
		expect(saved?.path).toBe("/cache/open/kdbx-1/out.kdbx");
		expect(await saved?.read(0, 2)).toEqual(new Uint8Array([3, 217]));

		await saved?.release?.();
		expect(h.calls.at(-1)).toEqual({
			cmd: "files_discard_kdbx",
			args: { dir: "/cache/open/kdbx-1" },
		});
	});
});

describe("desktop portable vault (.bramble)", () => {
	const blob = {
		slotId: "S",
		salt: "SA",
		verifier: "V",
		wrapIv: "WI",
		wrappedVek: "WV",
		entriesIv: "EI",
		entriesCiphertext: "EC",
	};

	it("seals and opens through the shell, magicVersion as a number array", async () => {
		h.replies.crypto_seal_portable_vault = blob;
		h.replies.crypto_open_portable_vault = "[]";
		const magicVersion = new Uint8Array([86, 76, 84, 49, 0, 1]);

		expect(
			await desktopCrypto.sealPortableVault?.({ entriesJson: "[]", password: "pw", magicVersion }),
		).toEqual(blob);
		expect(
			await desktopCrypto.openPortableVault?.({ password: "pw", file: blob, magicVersion }),
		).toBe("[]");
		expect(h.calls).toEqual([
			{
				cmd: "crypto_seal_portable_vault",
				args: { entriesJson: "[]", password: "pw", magicVersion: [86, 76, 84, 49, 0, 1] },
			},
			{
				cmd: "crypto_open_portable_vault",
				args: { password: "pw", file: blob, magicVersion: [86, 76, 84, 49, 0, 1] },
			},
		]);
	});

	it("answers a wrong password with null", async () => {
		h.replies.crypto_open_portable_vault = null;
		expect(
			await desktopCrypto.openPortableVault?.({
				password: "nope",
				file: blob,
				magicVersion: new Uint8Array([1]),
			}),
		).toBeNull();
	});
});

// Desktop's adapter is written by hand, so a call added to the shared one can be missed here,
// and the UI offers the feature anyway (the .bramble export once failed like that).
describe("desktop crypto coverage", () => {
	it("implements every call the shared adapter does", () => {
		const shared = buildCryptoAdapter(async () => ({}) as never);
		const missing = (a: object, b: object) => Object.keys(a).filter((k) => !(k in b));
		expect(missing(shared, desktopCrypto)).toEqual([]);
		expect(missing(shared.withVault?.("a") ?? {}, cryptoFor("a"))).toEqual([]);
	});
});

describe("desktop entries", () => {
	it("seals a whole vault's entries in one command", async () => {
		const sealed = [{ ciphertext: "c", iv: "i", wrappedDek: "w", dekIv: "d" }];
		h.replies.crypto_encrypt_entries = sealed;
		expect(await desktopCrypto.encryptEntries?.(["{}"])).toEqual(sealed);
		expect(h.calls).toEqual([{ cmd: "crypto_encrypt_entries", args: { plaintextJsons: ["{}"] } }]);
	});
});

describe("desktop mailbox crypto", () => {
	it("invokes the mailbox commands with camelCase arguments", async () => {
		h.replies.crypto_mailbox_id = "id";
		h.replies.crypto_mailbox_seal = "sealed";
		h.replies.crypto_mailbox_open = "opened";
		expect(await desktopCrypto.mailboxId?.("G")).toBe("id");
		expect(await desktopCrypto.mailboxSeal?.("G", "A", "P")).toBe("sealed");
		expect(await desktopCrypto.mailboxOpen?.("G", "A", "S")).toBe("opened");
		expect(h.calls).toEqual([
			{ cmd: "crypto_mailbox_id", args: { groupKeyB64: "G" } },
			{ cmd: "crypto_mailbox_seal", args: { groupKeyB64: "G", aad: "A", plaintext: "P" } },
			{ cmd: "crypto_mailbox_open", args: { groupKeyB64: "G", aad: "A", sealedB64: "S" } },
		]);
	});
});

describe("desktop vault keys", () => {
	it("creates and rotates without taking the key back from the shell", async () => {
		h.replies.crypto_generate_vek = "KEY";
		h.replies.crypto_rotate_vek = "KEY";
		expect(await desktopCrypto.generateVek()).toBeUndefined();
		expect(await desktopCrypto.rotateVek()).toBeUndefined();
	});

	it("names its vault in every call that uses a key, and in none that doesn't", async () => {
		const magicVersion = new Uint8Array([1]);
		const one = (vault: string) => ({ iv: vault, ciphertext: "" }) as never;
		const slot = { password: "p", saltB64: "s", slotIdB64: "i", verifierB64: "v", magicVersion };
		const wrapped = { ...slot, hmacSecretB64: "h", wrapIvB64: "w", wrappedVekB64: "k" };
		const b = desktopCrypto.withVault?.("b") ?? desktopCrypto;
		const keyed: (() => Promise<unknown> | undefined)[] = [
			() => b.generateVek(),
			() => b.unlockWithVek("K"),
			() => b.rotateVek(),
			() => b.isLocked(),
			() => b.wrapVekPassword(slot),
			() => b.unwrapVekPassword(wrapped),
			() => b.wrapVekWebauthn(wrapped),
			() => b.unwrapVekWebauthn(wrapped),
			() => b.unwrapVekTwoFactor({ password: "p", payloadB64: "x", secretB64: "y" }),
			() => b.verifyTwoFactorPassword("p", "x"),
			() => b.rewrapTwoFactorSlots("p", []),
			() => b.makeTwoFactorSlots("p", []),
			() => b.encryptEntry("{}"),
			() => b.encryptEntries?.([]),
			() => b.decryptEntry(one("")),
			() => b.decryptEntries([]),
			() => b.encryptWithVek("{}"),
			() => b.decryptWithVek("", ""),
			() => b.mailboxId?.("G"),
			() => b.mailboxSeal?.("G", "A", "P"),
			() => b.mailboxOpen?.("G", "A", "S"),
			() => b.openVaultBackup?.({ password: "p", file: magicVersion, magicVersion } as never),
		];
		for (const call of keyed) await call();
		expect(h.calls.map(({ cmd, args }) => [cmd, (args as { vaultId?: string }).vaultId])).toEqual(
			h.calls.map(({ cmd }) => [cmd, "b"]),
		);
		expect(h.calls).toHaveLength(keyed.length);

		h.calls = [];
		await b.verifyPasswordSlot(slot);
		await b.verifyWebauthnSlot(wrapped);
		expect(h.calls.every(({ args }) => !("vaultId" in (args as object)))).toBe(true);
	});
});

// Sync, the unlock screen and the opened attachments all go by what the adapter reports.
describe("desktop vault session", () => {
	const heard: string[] = [];
	beforeEach(() => {
		heard.length = 0;
		const offs = [
			onVaultStateChange((locked) => heard.push(locked ? "all locked" : "opened")),
			onVaultClosed((id) => heard.push(`${id} closed`)),
			onExternalLock(() => heard.push("a's window"), "a"),
			onExternalLock(() => heard.push("b's window"), "b"),
			onExternalUnlock((id) => heard.push(`${id} unlocked elsewhere`)),
		];
		return () => {
			for (const off of offs) off();
		};
	});
	const unlock = (vaultId: string) =>
		cryptoFor(vaultId).unwrapVekPassword({ magicVersion: new Uint8Array() } as never);

	it("reports an unlock only once the password was right", async () => {
		h.replies.crypto_unwrap_vek_password = false;
		expect(await unlock("a")).toBe(false);
		expect(heard).toEqual([]);
		h.replies.crypto_unwrap_vek_password = true;
		expect(await unlock("a")).toBe(true);
		expect(heard).toEqual(["opened"]);
	});

	it("closes one vault and leaves the others, until it was the last", async () => {
		h.replies.crypto_open_vaults = ["b"];
		await cryptoFor("a").closeVault?.();
		expect(h.calls[0]).toEqual({ cmd: "crypto_close_vault", args: { vaultId: "a" } });
		expect(heard).toEqual(["a closed", "a's window"]);

		heard.length = 0;
		h.replies.crypto_open_vaults = [];
		await cryptoFor("b").closeVault?.();
		expect(heard).toEqual(["all locked", "b's window"]);
	});

	it("locks every vault from any of them", async () => {
		await cryptoFor("a").lock();
		expect(h.calls).toEqual([{ cmd: "crypto_lock", args: undefined }]);
		expect(heard).toEqual(["all locked", "a's window", "b's window"]);
	});

	it("tells a vault's window about its own lock alone", () => {
		const own: string[] = [];
		const off = cryptoFor("a").onExternalLock(() => own.push("a"));
		closed({ vaultId: "b", othersOpen: true });
		expect(own).toEqual([]);
		closed({ vaultId: "a", othersOpen: true });
		expect(own).toEqual(["a"]);
		off();
	});
});
