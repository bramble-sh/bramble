// CryptoAdapter backed by the Rust process, not WASM. Every call is a Tauri command over
// IPC; the VEK lives in the shell and never enters this webview, which is the whole reason
// the desktop app is a Rust binary. See docs/desktop-port.md.
//
// The core's structs already serialize camelCase, so the command results land in the shapes
// @core/adapters/crypto declares and need no mapping.

import type {
	CryptoAdapter,
	EncryptedPayload,
	KdbxRawEntry,
	KeyFile,
	OpenedVaultBackup,
	OpenKdbxInput,
	OpenPortableVaultInput,
	OpenVaultBackupInput,
	PasskeyAssertion,
	PasskeyImportResult,
	PasskeyPrfOutput,
	PasskeyRegistration,
	PasswordSlotBlob,
	SaveKdbxInput,
	SealPortableVaultInput,
	UnwrapPasswordSlotInput,
	UnwrapWebauthnSlotInput,
	VekEncrypted,
	VerifyPasswordSlotInput,
	VerifyWebauthnSlotInput,
	WrapPasswordSlotInput,
	WrapWebauthnSlotInput,
} from "@core/adapters/crypto";
import { bytesToBase64 } from "@core/util/bytes";
import type { PortableVaultBlob } from "@core/wasm";
import { invoke } from "@tauri-apps/api/core";
import { rawBytes } from "./files";
import {
	closed,
	onExternalChange,
	onExternalLock,
	onExternalUnlock,
	opened,
} from "./vault-session";

/**
 * `magicVersion` is a Uint8Array in the adapter contract; Tauri's IPC is JSON, and the
 * command signature takes `Vec<u8>`, so it rides as a plain number array.
 */
function bytes(v: Uint8Array): number[] {
	return Array.from(v);
}

/** Phase 0 gaps. These throw rather than silently no-op so a wired-up UI fails loudly. */
function notWired(what: string): never {
	throw new Error(`${what} is not wired on desktop yet`);
}

/** `holdVek` is for pairing: the shell keeps the vault's key for the invite and hands back a
 * stand-in, which it swaps for the key as the bundle is encrypted (src-tauri/src/held_key.rs). */
export interface DesktopCrypto extends CryptoAdapter {
	holdVek(): Promise<string>;
}

/**
 * The adapter for one vault's key in the shell, which holds one for every open vault. Without an id
 * it locks and asks about all of them, and its key calls name no vault: the key a device joining a
 * group has before its vault exists. See docs/multiple-vaults.md, "Keeping several vaults open".
 */
function desktopCryptoFor(vaultId?: string): DesktopCrypto {
	/** A command that uses the vault's key. */
	const withKey = <T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> =>
		invoke<T>(cmd, { ...args, vaultId });
	/** An unlock: a wrong password or key answers false rather than throwing, so the opening is
	 * reported on the result, not on the call completing. */
	const unlock = async (cmd: string, args: Record<string, unknown>): Promise<boolean> => {
		const ok = await withKey<boolean>(cmd, args);
		if (ok) opened(vaultId);
		return ok;
	};

	return {
		withVault: desktopCryptoFor,

		// Every path that leaves a key loaded reports it, and only after the Rust side confirms: roster
		// sync runs on this signal, and a merge cannot decrypt anything while locked.
		generateVek: async () => {
			await withKey<void>("crypto_generate_vek");
			opened(vaultId);
		},
		unlockWithVek: async (vekB64) => {
			await withKey<void>("crypto_unlock_with_vek", { vekB64 });
			opened(vaultId);
		},
		holdVek: () => withKey<string>("crypto_hold_vek"),
		rotateVek: async () => {
			await withKey<void>("crypto_rotate_vek");
		},
		lock: async () => {
			await invoke<void>("crypto_lock");
			closed();
		},
		...(vaultId === undefined
			? {}
			: {
					closeVault: async () => {
						await withKey<void>("crypto_close_vault");
						const open = await invoke<string[]>("crypto_open_vaults");
						closed({ vaultId, othersOpen: open.length > 0 });
					},
				}),
		isLocked: () => withKey<boolean>("crypto_is_locked"),

		// Sync merges write entries out of band, so the open list has to be told. The shell's
		// auto-lock arrives as a Tauri event (../auto-lock.ts).
		onExternalLock: (cb) => onExternalLock(cb, vaultId),
		onExternalUnlock,
		onExternalChange: (cb) => onExternalChange(cb, vaultId),

		generateSalt: () => invoke<string>("crypto_generate_salt"),
		generateSlotId: () => invoke<string>("crypto_generate_slot_id"),

		wrapVekPassword: (input: WrapPasswordSlotInput) =>
			withKey<PasswordSlotBlob>("crypto_wrap_vek_password", {
				password: input.password,
				saltB64: input.saltB64,
				slotIdB64: input.slotIdB64,
				magicVersion: bytes(input.magicVersion),
			}),
		unwrapVekPassword: (input: UnwrapPasswordSlotInput) =>
			unlock("crypto_unwrap_vek_password", {
				password: input.password,
				saltB64: input.saltB64,
				slotIdB64: input.slotIdB64,
				verifierB64: input.verifierB64,
				wrapIvB64: input.wrapIvB64,
				wrappedVekB64: input.wrappedVekB64,
				magicVersion: bytes(input.magicVersion),
			}),
		verifyPasswordSlot: (input: VerifyPasswordSlotInput) =>
			invoke<boolean>("crypto_verify_password_slot", {
				password: input.password,
				saltB64: input.saltB64,
				slotIdB64: input.slotIdB64,
				verifierB64: input.verifierB64,
				magicVersion: bytes(input.magicVersion),
			}),

		// Wired because the core calls cost nothing, but `securityKeys` is off for desktop in
		// flags.ts: the webview has no usable WebAuthn, so nothing can produce an hmac-secret
		// until there is a native CTAP path.
		wrapVekWebauthn: (input: WrapWebauthnSlotInput) =>
			withKey<PasswordSlotBlob>("crypto_wrap_vek_webauthn", {
				hmacSecretB64: input.hmacSecretB64,
				slotIdB64: input.slotIdB64,
				magicVersion: bytes(input.magicVersion),
			}),
		unwrapVekWebauthn: (input: UnwrapWebauthnSlotInput) =>
			unlock("crypto_unwrap_vek_webauthn", {
				hmacSecretB64: input.hmacSecretB64,
				slotIdB64: input.slotIdB64,
				verifierB64: input.verifierB64,
				wrapIvB64: input.wrapIvB64,
				wrappedVekB64: input.wrappedVekB64,
				magicVersion: bytes(input.magicVersion),
			}),
		verifyWebauthnSlot: (input: VerifyWebauthnSlotInput) =>
			invoke<boolean>("crypto_verify_webauthn_slot", {
				hmacSecretB64: input.hmacSecretB64,
				slotIdB64: input.slotIdB64,
				verifierB64: input.verifierB64,
				magicVersion: bytes(input.magicVersion),
			}),

		unwrapVekTwoFactor: ({ password, payloadB64, secretB64 }) =>
			unlock("crypto_unwrap_vek_two_factor", { password, payloadB64, secretB64 }),
		verifyTwoFactorPassword: (password, payloadB64) =>
			withKey<boolean | null>("crypto_verify_two_factor_password", { password, payloadB64 }),
		rewrapTwoFactorSlots: (password, payloadsB64) =>
			withKey<(string | null)[]>("crypto_rewrap_two_factor_slots", { password, payloadsB64 }),
		makeTwoFactorSlots: (password, factors) =>
			withKey<string[]>("crypto_make_two_factor_slots", { password, factors }),
		readKeyFile: (text) => invoke<KeyFile>("crypto_read_key_file", { text }),

		encryptEntry: (plaintextJson) =>
			withKey<EncryptedPayload>("crypto_encrypt_entry", { plaintextJson }),
		encryptEntries: (plaintextJsons) =>
			withKey<EncryptedPayload[]>("crypto_encrypt_entries", { plaintextJsons }),
		decryptEntry: (payload) => withKey<string>("crypto_decrypt_entry", { payload }),
		// One IPC round trip for the whole vault, not one per entry.
		decryptEntries: (payloads) =>
			withKey<(string | null)[]>("crypto_decrypt_entries", { payloads }),
		encryptWithVek: (plaintext) => withKey<VekEncrypted>("crypto_encrypt_with_vek", { plaintext }),
		decryptWithVek: (iv, ciphertext) =>
			withKey<string>("crypto_decrypt_with_vek", { iv, ciphertext }),
		mailboxId: (groupKeyB64) => withKey<string>("crypto_mailbox_id", { groupKeyB64 }),
		mailboxSeal: (groupKeyB64, aad, plaintext) =>
			withKey<string>("crypto_mailbox_seal", { groupKeyB64, aad, plaintext }),
		mailboxOpen: (groupKeyB64, aad, sealedB64) =>
			withKey<string>("crypto_mailbox_open", { groupKeyB64, aad, sealedB64 }),

		// A .bramble file, under a key made for that file alone, never the vault's VEK.
		sealPortableVault: (input: SealPortableVaultInput) =>
			invoke<PortableVaultBlob>("crypto_seal_portable_vault", {
				entriesJson: input.entriesJson,
				password: input.password,
				magicVersion: bytes(input.magicVersion),
			}),
		// null is a wrong password, not an error.
		openPortableVault: (input: OpenPortableVaultInput) =>
			invoke<string | null>("crypto_open_portable_vault", {
				password: input.password,
				file: input.file,
				magicVersion: bytes(input.magicVersion),
			}),
		openVaultBackup: (input: OpenVaultBackupInput) =>
			withKey<OpenedVaultBackup | null>("crypto_open_vault_backup", {
				password: input.password,
				file: input.file,
				magicVersion: bytes(input.magicVersion),
				entries: input.entries,
				files: input.files,
			}),

		// Passkey PROVIDER (mint/assert for other sites) stays unwired, and not just for effort:
		// a Tauri webview has no WebAuthn surface to intercept and no OS registration, so there is
		// nothing here to serve. macOS gets it through an ASCredentialProviderExtension instead,
		// which is Swift calling this same core. See docs/macos-credential-provider.md.
		passkeyMakeCredential: (): Promise<PasskeyRegistration> => notWired("Passkey provider"),
		passkeyGetAssertion: (): Promise<PasskeyAssertion> => notWired("Passkey assertion"),
		passkeyPrfEval: (): Promise<PasskeyPrfOutput> => notWired("Passkey PRF"),

		// Importing them is a different question, and the answer is yes: desktop is a full sync
		// peer, so a passkey dropped here never reaches the user's phone or browser either.
		passkeyImportPkcs8: (pkcs8B64) =>
			invoke<PasskeyImportResult>("crypto_passkey_import_pkcs8", { pkcs8B64 }),

		// Rejects with a bare KDBX_* code string (Tauri rejects with the command's error, not an
		// Error object); `kdbxErrorMessage` reads either.
		//
		// The shell unpacks the attachments into a folder among the decrypted copies (swept on lock)
		// and grants each to the sealer, which reads it there: none crosses back into the webview.
		async openKdbx(input: OpenKdbxInput) {
			const db = await withKey<{
				entries: KdbxRawEntry[];
				attachments: { token: string; size: number }[];
				dir: string;
			}>("crypto_open_kdbx", {
				fileB64: bytesToBase64(input.file),
				password: input.password,
				keyfileB64: input.keyfile ? bytesToBase64(input.keyfile) : undefined,
			});
			return {
				entries: db.entries,
				attachments: db.attachments.map(({ token, size }) => ({
					source: { kind: "granted" as const, token, size },
					size,
				})),
				release: () => invoke<void>("files_discard_kdbx", { dir: db.dir }),
			};
		},

		// The shell writes the database to a folder among the decrypted copies, opening each
		// attachment from the store there, and the save dialog's path gets a copy of that file:
		// neither the database nor an attachment crosses into the webview.
		async saveKdbx(input: SaveKdbxInput) {
			const saved = await invoke<{ path: string; size: number; dir: string }>("files_save_kdbx", {
				vaultId: input.vaultId,
				name: input.name,
				entries: input.entries,
				password: input.password,
				files: input.files.map(({ entry, record, name }) => ({
					entry,
					name,
					hash: record.hash,
					size: record.size,
					wrappedFek: record.wrappedFek,
					fekIv: record.fekIv,
					noncePrefix: record.noncePrefix,
				})),
			});
			return {
				size: saved.size,
				path: saved.path,
				read: (offset: number, length: number) =>
					rawBytes("files_read_kdbx", { path: saved.path, offset, length }),
				release: () => invoke<void>("files_discard_kdbx", { dir: saved.dir }),
			};
		},
	};
}

/** Every vault at once: lock them all, or ask whether any is open. */
export const desktopCrypto: DesktopCrypto = desktopCryptoFor();

/** The adapter for one vault's key. */
export const cryptoFor = desktopCryptoFor;
