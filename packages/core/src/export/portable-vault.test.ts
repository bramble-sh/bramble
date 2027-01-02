import { describe, expect, it, vi } from "vitest";
import type { EntryData } from "../hooks/useVault";
import { decodeVaultBlob, findPasswordSlot } from "../vault-format";
import type { PortableVaultBlob } from "../wasm";
import { portableVaultFile, sealPortableVaultFile } from "./portable-vault";

// The crypto is pinned natively (core-rust portable_vault_tests). What these cover is the
// TS half: that the sealed pieces survive a trip through the real VLT1 encoder and come
// back byte-identical, so a file this writes is one the reader can take apart.

const b64 = (n: number, len: number) => btoa(String.fromCharCode(...new Uint8Array(len).fill(n)));

const sealed: PortableVaultBlob = {
	slotId: b64(0x10, 16),
	salt: b64(0x20, 16),
	verifier: b64(0x30, 32),
	wrapIv: b64(0x40, 12),
	wrappedVek: b64(0x50, 48),
	entriesIv: b64(0x60, 12),
	entriesCiphertext: b64(0x70, 64),
};

const login = (name: string): EntryData => ({
	type: "login",
	name,
	urls: [],
	username: "u",
	password: "p",
});

function fakeCrypto() {
	return {
		sealPortableVault: vi.fn(async (_input: { entriesJson: string; password: string }) => sealed),
		openPortableVault: vi.fn(async () => JSON.stringify({ entries: [login("a")] })),
	};
}

describe("sealPortableVaultFile", () => {
	it("frames the sealed pieces so the reader gets them back unchanged", async () => {
		const crypto = fakeCrypto();
		const bytes = await sealPortableVaultFile(crypto, [login("a")], "file-pw");
		const blob = decodeVaultBlob(bytes);
		expect(portableVaultFile(blob, findPasswordSlot(blob))).toEqual(sealed);
	});

	it("hands the core the entries as JSON, with the file password", async () => {
		const crypto = fakeCrypto();
		await sealPortableVaultFile(crypto, [login("a"), login("b")], "file-pw");
		const arg = crypto.sealPortableVault.mock.calls[0]?.[0];
		if (!arg) throw new Error("the core was never asked to seal anything");
		expect(arg.password).toBe("file-pw");
		expect(JSON.parse(arg.entriesJson).entries).toHaveLength(2);
	});

	// importMany builds `{ id, ...data }` over an id it has already stamped, so an id left in
	// the payload overwrites it and the write dies on "missing sync stamp for entry <id>".
	it("strips vault-local ids, which would collide with the ones the importer mints", async () => {
		const crypto = fakeCrypto();
		await sealPortableVaultFile(crypto, [{ ...login("a"), id: "vault-local" }], "pw");
		const arg = crypto.sealPortableVault.mock.calls[0]?.[0];
		if (!arg) throw new Error("the core was never asked to seal anything");
		expect(JSON.parse(arg.entriesJson).entries[0]).not.toHaveProperty("id");
	});

	// Sync bookkeeping names this vault's devices and when each field changed; a file made to be
	// handed to someone carries the content only (the importer stamps afresh anyway).
	it("strips part stamps", async () => {
		const crypto = fakeCrypto();
		const at = { wall: 5, counter: 0, node: "device-uuid" };
		const stamped = {
			...login("a"),
			id: "vault-local",
			partStamps: { notes: at },
			itemStamps: { urls: { "https://a.example": at } },
			partStampsAt: at,
		};
		await sealPortableVaultFile(crypto, [stamped], "pw");
		const arg = crypto.sealPortableVault.mock.calls[0]?.[0];
		if (!arg) throw new Error("the core was never asked to seal anything");
		expect(JSON.parse(arg.entriesJson).entries[0]).toEqual(login("a"));
	});

	it("keeps an SSH key's hosts and agent switch", async () => {
		const crypto = fakeCrypto();
		const key: EntryData = {
			type: "ssh-key",
			name: "Deploy",
			publicKey: "",
			privateKey: "k",
			hosts: ["github.com"],
			agentDisabled: true,
		};
		await sealPortableVaultFile(crypto, [key], "pw");
		const arg = crypto.sealPortableVault.mock.calls[0]?.[0];
		if (!arg) throw new Error("the core was never asked to seal anything");
		expect(JSON.parse(arg.entriesJson).entries[0]).toMatchObject({
			hosts: ["github.com"],
			agentDisabled: true,
		});
	});

	it("refuses where the platform has no sealing call", async () => {
		await expect(sealPortableVaultFile({}, [login("a")], "pw")).rejects.toThrow(/isn't available/);
	});
});

describe("sealPortableVaultFile: identities", () => {
	it("carries an identity whole, nested parts and all", async () => {
		const crypto = fakeCrypto();
		const identity = {
			type: "identity",
			name: "Personal",
			person: { first: "Ada", suffix: "Jr" },
			address: { street: "1 Main St\nApt 4", district: "Old Town" },
			birthday: "1815-12-10",
		} as unknown as EntryData;
		await sealPortableVaultFile(crypto, [identity], "file-pw");
		const arg = crypto.sealPortableVault.mock.calls[0]?.[0];
		expect(JSON.parse(arg?.entriesJson ?? "{}").entries).toEqual([identity]);
	});
});
