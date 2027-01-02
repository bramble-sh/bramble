// Vaults and backups that released versions wrote (scripts/capture-old-vaults.mjs), opened by
// today's code with the real crypto. A vault made in 1.0.0 has to open in every version after it.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { CryptoAdapter } from "@core/adapters/crypto";
import type { BackupKey } from "@core/backup/open-with";
import { readPickedBackup } from "@core/backup/restore";
import { bytesSource } from "@core/backup/zip";
import { bytesToBase64 } from "@core/util/bytes";
import { normalizeRecoveryCode } from "@core/vault/recovery-code";
import {
	decodeVaultBlob,
	encodeVaultBlob,
	findRecoverySlots,
	findWebauthnSlots,
	verifierPrefix,
} from "@core/vault-format";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { memoryStorage } from "../testing/memory-storage";
import { wasmCrypto } from "../testing/wasm-crypto";
import { VaultSession } from "./session";

const FIXTURES = `${process.cwd()}/../extension/src/fixtures/old-vaults`;
const versions = readdirSync(FIXTURES, { withFileTypes: true })
	.filter((d) => d.isDirectory())
	.map((d) => d.name);

interface OldVault {
	password: string;
	emergencyCode: string;
	/** What the security key answered with, so its slot opens without the key. */
	securityKeyPrf: string;
	login: { name: string; url: string; username: string; password: string };
}

/** 1.0.0 stored its entries as a bare list, which 1.1.0 stopped reading four days later. Its slots
 * still open; the vault is refused by name. */
const OLD_ENTRIES = "1.0.0";

let crypto: CryptoAdapter;

beforeAll(async () => {
	crypto = await wasmCrypto();
});

describe.each(versions)("a vault made in %s", (version) => {
	const read = (name: string) => new Uint8Array(readFileSync(`${FIXTURES}/${version}/${name}`));
	const old: OldVault = JSON.parse(readFileSync(`${FIXTURES}/${version}/vault.json`, "utf8"));

	const restored = async (name: string, key: BackupKey = { password: old.password }) => {
		const session = new VaultSession(memoryStorage(), crypto);
		const picked = await session.readBackup(bytesSource(read(name)));
		const { report } = await session.restore(picked, "Old", key);
		return { session, report };
	};
	const expectTheLogin = (session: VaultSession) =>
		expect(session.entries()).toMatchObject([
			{
				name: old.login.name,
				username: old.login.username,
				password: old.login.password,
				urls: [old.login.url],
			},
		]);
	const entriesOpen = (name: string) => {
		const blob = decodeVaultBlob(read(name));
		return crypto.decryptWithVek(
			bytesToBase64(blob.entriesIv),
			bytesToBase64(blob.entriesCiphertext),
		);
	};

	it.runIf(version === OLD_ENTRIES)("is refused as too old", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		await expect(restored("vault.bramble")).rejects.toThrow(/created by an incompatible version/);
	});

	it.skipIf(version === OLD_ENTRIES)("restores and opens with its password", async () => {
		expectTheLogin((await restored("vault.bramble")).session);
	});

	it.skipIf(version === OLD_ENTRIES)("opens while it's still empty", async () => {
		expect((await restored("empty.bramble")).session.entries()).toEqual([]);
	});

	it.skipIf(version === OLD_ENTRIES)("restores and opens with its emergency code", async () => {
		const { session } = await restored("vault.bramble", { emergencyCode: old.emergencyCode });
		expectTheLogin(session);
		await expect(restored("vault.bramble", { emergencyCode: "ABCDE" })).rejects.toThrow(
			/Incorrect emergency code/,
		);
	});

	it("opens with its emergency code", async () => {
		await crypto.lock();
		const [slot] = findRecoverySlots(decodeVaultBlob(read("vault.bramble")));
		const opened = await crypto.unwrapVekPassword({
			password: normalizeRecoveryCode(old.emergencyCode),
			saltB64: bytesToBase64(slot!.salt),
			slotIdB64: bytesToBase64(slot!.slotId),
			verifierB64: bytesToBase64(slot!.verifier),
			wrapIvB64: bytesToBase64(slot!.wrapIv),
			wrappedVekB64: bytesToBase64(slot!.wrappedVek),
			magicVersion: verifierPrefix(),
		});
		expect(opened).toBe(true);
		await expect(entriesOpen("vault.bramble")).resolves.toContain('"wrappedDek"');
	});

	it("opens with its security key", async () => {
		await crypto.lock();
		const slots = findWebauthnSlots(decodeVaultBlob(read("vault-with-key.bramble")));
		expect(slots).toHaveLength(1);
		const [slot] = slots;
		const opened = await crypto.unwrapVekWebauthn({
			hmacSecretB64: Buffer.from(old.securityKeyPrf, "hex").toString("base64"),
			slotIdB64: bytesToBase64(slot!.slotId),
			verifierB64: bytesToBase64(slot!.verifier),
			wrapIvB64: bytesToBase64(slot!.wrapIv),
			wrappedVekB64: bytesToBase64(slot!.wrappedVek),
			magicVersion: verifierPrefix(),
		});
		expect(opened).toBe(true);
		await expect(entriesOpen("vault-with-key.bramble")).resolves.toContain('"wrappedDek"');
	});

	it("is written back byte for byte", () => {
		const bytes = read("vault-with-key.bramble");
		expect(encodeVaultBlob(decodeVaultBlob(bytes))).toEqual(bytes);
	});

	it.runIf(existsSync(`${FIXTURES}/${version}/backup-with-attachment.bramble`))(
		"restores from a backup with an attachment",
		async () => {
			const name = "backup-with-attachment.bramble";
			const picked = await readPickedBackup(bytesSource(read(name)));
			expect(picked).toMatchObject({ ok: true, picked: { attachments: [{}] } });
			const { session, report } = await restored(name);
			expectTheLogin(session);
			expect(report.attachmentsNotKept).toBe(1);
		},
	);
});
