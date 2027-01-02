// Vault bytes and records for tests that need well-formed ones but never really open them.

import type { EntryData } from "../hooks/useVault";
import type { FileRecord, SyncedSettings } from "../sync";
import { bytesToBase64 } from "../util/bytes";
import { emptyVaultEntries, type VaultEntries } from "../vault/entry-mutations";
import { BACKUP_TWO_FACTOR } from "../vault/two-factor-records";
import { personSlotPayload } from "../vault/two-factor-slot";
import {
	encodeVaultBlob,
	LEN_IV,
	LEN_SALT,
	LEN_SLOT_ID,
	LEN_VERIFIER,
	LEN_WRAP_IV,
	LEN_WRAPPED_VEK,
	type OpaqueSlot,
	type PasswordSlot,
	SLOT_KIND_PASSWORD,
	SLOT_KIND_TWO_FACTOR,
	type VaultBlob,
} from "../vault-format";

/** `n` bytes counting up from `base`: distinct per base, and readable in a failure diff. */
export const fill = (n: number, base: number): Uint8Array =>
	Uint8Array.from({ length: n }, (_, i) => (base + i) & 0xff);

/** A well-formed password slot. Its bytes are filler: nothing here unwraps it. */
export function passwordSlot(): PasswordSlot {
	return {
		kind: SLOT_KIND_PASSWORD,
		slotId: fill(LEN_SLOT_ID, 0x10),
		salt: fill(LEN_SALT, 0x20),
		verifier: fill(LEN_VERIFIER, 0x30),
		wrapIv: fill(LEN_WRAP_IV, 0x40),
		wrappedVek: fill(LEN_WRAPPED_VEK, 0x50),
	};
}

/** A two-factor slot as vault/two-factor-slot.ts reads it: factor 1 is a security key, 2 this device,
 * 3 a key file. What it seals is filler. */
export function twoFactorSlot(factor: number, params: Uint8Array, salt = 0x20): OpaqueSlot {
	return {
		kind: SLOT_KIND_TWO_FACTOR,
		payload: Uint8Array.from([
			...[1, 1, factor],
			...fill(16, 0x10),
			...fill(16, salt),
			...[params.length >> 8, params.length & 0xff],
			...params,
			...fill(152, 0x30),
		]),
	};
}

export const securityKeySlot = (
	credential: string,
	{ flags = 1, prfSalt = 0x40, rpId = "bramble.sh" } = {},
): OpaqueSlot =>
	twoFactorSlot(
		1,
		Uint8Array.from([
			flags,
			...fill(32, prfSalt),
			rpId.length,
			...new TextEncoder().encode(rpId + credential),
		]),
	);

/** One person's two-factor slots, in a vault several people open. */
export const personSlot = (person: number, ...slots: OpaqueSlot[]): OpaqueSlot => ({
	kind: SLOT_KIND_TWO_FACTOR,
	payload: personSlotPayload({
		personId: fill(16, person),
		payloads: slots.map((s) => s.payload),
	}),
});

/** A one-slot vault holding `entriesCiphertext`, empty by default. */
export function testVaultBlob(entriesCiphertext: Uint8Array = new Uint8Array(0)): VaultBlob {
	return { slots: [passwordSlot()], entriesIv: fill(LEN_IV, 0x70), entriesCiphertext };
}

/** The same, encoded as it sits on disk. */
export const testVaultBytes = (entriesCiphertext?: Uint8Array): Uint8Array =>
	encodeVaultBlob(testVaultBlob(entriesCiphertext));

/** A file record whose crypto fields are placeholders, for code that routes records and never
 * opens one. */
export function fileRecord(overrides: Partial<FileRecord> = {}): FileRecord {
	return {
		id: "f1",
		hlc: { wall: 1, counter: 0, node: "n" },
		hash: "a".repeat(64),
		size: 100,
		wrappedFek: "wf",
		fekIv: "fi",
		noncePrefix: "np",
		metaBlob: "mb",
		metaIv: "mi",
		...overrides,
	};
}

export const emptyEntries = (): VaultEntries => emptyVaultEntries();

export const loginEntry = (name: string): EntryData => ({
	type: "login",
	name,
	urls: [],
	username: "u",
	password: "p",
});

/** Settings that say the vault's backups need a second factor, for tests whose vault key only
 * takes base64 off. */
export function backupsNeedTwoFactor(): SyncedSettings {
	const named = JSON.stringify({ name: BACKUP_TWO_FACTOR, value: { on: true } });
	const ciphertext = bytesToBase64(new TextEncoder().encode(named));
	const hlc = { wall: 1, counter: 0, node: "n" };
	return { [BACKUP_TWO_FACTOR]: { hlc, value: { v: 1, iv: "", ciphertext } } };
}

/** A vault holding only `settings`, under the same kind of key. */
export const vaultWithSettings = (settings: SyncedSettings): Uint8Array =>
	testVaultBytes(
		new TextEncoder().encode(JSON.stringify({ entries: [], tombstones: [], settings })),
	);
