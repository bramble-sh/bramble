/// <reference types="chrome" />

import type {
	CryptoAdapter,
	EncryptedPayload,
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
import { fileSource } from "@core/backup/restore";
import type { PortableVaultBlob } from "@core/wasm";
import { openKdbxInWorker } from "./crypto/kdbx-open";
import type {
	CryptoDecrypt,
	CryptoDecryptBatch,
	CryptoDecryptOuter,
	CryptoEncrypt,
	CryptoEncryptBatch,
	CryptoEncryptOuter,
	CryptoMailboxId,
	CryptoMailboxOpen,
	CryptoMailboxSeal,
	CryptoMakeTwoFactorSlots,
	CryptoPasskeyGet,
	CryptoPasskeyImportPkcs8,
	CryptoPasskeyMake,
	CryptoPasskeyPrf,
	CryptoReadKeyFile,
	CryptoRewrapTwoFactorSlots,
	CryptoUnlockWithVek,
	CryptoUnwrapPasswordSlot,
	CryptoUnwrapTwoFactorSlot,
	CryptoUnwrapWebauthnSlot,
	CryptoVerifyPasswordSlot,
	CryptoVerifyTwoFactorPassword,
	CryptoVerifyWebauthnSlot,
	CryptoWrapPasswordSlot,
	CryptoWrapWebauthnSlot,
} from "./crypto/messages";
import { dropHandoff, readHandoff } from "./files/idb";
import { api, replyError } from "./platform-api";
import { isOwnVaultWrite, isVaultBlobKey } from "./storage";

// Backstop a stalled offscreen round-trip (e.g. a cold-start createDocument that
// never resolves) so the UI surfaces a retryable error instead of hanging forever.
const SEND_TIMEOUT_MS = 30_000;

/** For an op over a whole file or several (attach, open, a KeePass export): hundreds of chunks
 * through IndexedDB, not one entry's round trip, so longer before it is called stalled. */
export const FILE_OP_TIMEOUT_MS = 5 * 60_000;

function withTimeout<T>(promise: Promise<T>, label: string, ms: number): Promise<T> {
	return new Promise((resolve, reject) => {
		const t = setTimeout(() => reject(new Error(`${label} timed out — try again`)), ms);
		promise.then(resolve, reject).finally(() => clearTimeout(t));
	});
}

// Every CRYPTO_* op carries an optional top-level vaultId (set by withVault). The background's
// vek-store keys the per-vault VEK map by it; an absent id resolves to the active vault.
// Exported for the attachment adapter, whose ops take longer than one entry's (see files.ts).
export async function dispatch<T = unknown>(
	type: string,
	payload: unknown,
	vaultId: string | undefined,
	timeoutMs = SEND_TIMEOUT_MS,
): Promise<T> {
	const res = await withTimeout(
		api.runtime.sendMessage({ type, vaultId, payload }),
		type,
		timeoutMs,
	);
	if (!res?.ok) throw replyError(res, `crypto ${type} failed`);
	return res.data as T;
}

// Per-vault VEK session-key prefix (mirrors background/vek-store.ts). A view watches removal of
// its own vault's key as the cross-context lock signal, so locking vault A never locks vault B.
const VEK_KEY_PREFIX = "vault.vek:";

// sendMessage mangles Uint8Array into a plain object; send magicVersion as number[] instead.
function slotPayload(input: WrapPasswordSlotInput): CryptoWrapPasswordSlot {
	return {
		password: input.password,
		saltB64: input.saltB64,
		slotIdB64: input.slotIdB64,
		magicVersion: Array.from(input.magicVersion),
	};
}

function webauthnSlotPayload(input: WrapWebauthnSlotInput): CryptoWrapWebauthnSlot {
	return {
		hmacSecretB64: input.hmacSecretB64,
		slotIdB64: input.slotIdB64,
		magicVersion: Array.from(input.magicVersion),
	};
}

/** Build a crypto adapter whose ops target `vaultId` (undefined = the active vault). `withVault`
 * rebinds it; `useVault` scopes it to the active vault, like it scopes storage. */
function makeCrypto(vaultId?: string): CryptoAdapter {
	const send = <T = unknown>(type: string, payload?: unknown): Promise<T> =>
		dispatch<T>(type, payload, vaultId);

	return {
		withVault: (id: string) => makeCrypto(id),

		lock: () => send("CRYPTO_LOCK"),
		...(vaultId === undefined ? {} : { closeVault: () => send<void>("CRYPTO_CLOSE_VAULT") }),
		isLocked: () => send<boolean>("CRYPTO_IS_LOCKED"),

		onExternalLock(callback: () => void) {
			// Watch removal of this vault's own VEK session key. No id (base adapter, no active
			// vault) means nothing to watch.
			if (vaultId === undefined) return () => {};
			const key = `${VEK_KEY_PREFIX}${vaultId}`;
			const handler = (changes: Record<string, chrome.storage.StorageChange>) => {
				const change = changes[key];
				// Removal (value gone) means locked; a set value (unlock/resume) is self-driven, ignore.
				if (change && change.oldValue !== undefined && change.newValue === undefined) {
					callback();
				}
			};
			api.storage.session.onChanged.addListener(handler);
			return () => api.storage.session.onChanged.removeListener(handler);
		},

		onExternalUnlock(callback: (vaultId: string) => void) {
			// Another window opened a vault (shell.notifyVaultOpened). It never reaches the window that
			// sent it, so a window hears only of unlocks it didn't make.
			const handler = (message: { type?: string; payload?: { vaultId?: unknown } } | undefined) => {
				if (message?.type !== "VAULT_OPENED") return;
				const opened = message.payload?.vaultId;
				if (typeof opened !== "string" || (vaultId && opened !== vaultId)) return;
				callback(opened);
			};
			api.runtime.onMessage.addListener(handler);
			return () => api.runtime.onMessage.removeListener(handler);
		},

		onExternalChange(callback: () => void) {
			const handler = (message: { type?: string; vaultId?: string } | undefined) => {
				if (message?.type !== "VAULT_CHANGED_EXTERNAL") return;
				// A window on another vault has nothing to read, and its reload would publish its logins
				// under the open vault's autofill session.
				if (message.vaultId && vaultId && message.vaultId !== vaultId) return;
				callback();
			};
			// Another view's save, or the worker's: storage tells every context of every write, and
			// this one skips its own.
			const stored = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
				if (area !== "local") return;
				for (const [key, change] of Object.entries(changes)) {
					if (!isVaultBlobKey(key) || change.newValue === undefined) continue;
					// As above: another vault's blob is nothing to this window.
					if (vaultId && key.includes(":") && !key.endsWith(`:${vaultId}`)) continue;
					if (isOwnVaultWrite(key, change.newValue)) continue;
					callback();
					return;
				}
			};
			api.runtime.onMessage.addListener(handler);
			api.storage.onChanged.addListener(stored);
			return () => {
				api.runtime.onMessage.removeListener(handler);
				api.storage.onChanged.removeListener(stored);
			};
		},

		// Reaches every other extension page, never this one. Rejects with no other page open.
		notifyExternalChange() {
			void Promise.resolve(
				api.runtime.sendMessage({ type: "VAULT_CHANGED_EXTERNAL", vaultId }),
			).catch(() => {});
		},

		generateVek: () => send<void>("CRYPTO_GENERATE_VEK"),
		unlockWithVek: (vekB64) =>
			send("CRYPTO_UNLOCK_WITH_VEK", { vekB64 } satisfies CryptoUnlockWithVek),
		rotateVek: () => send<void>("CRYPTO_ROTATE_VEK"),

		generateSalt: () => send<string>("CRYPTO_GENERATE_SALT"),
		generateSlotId: () => send<string>("CRYPTO_GENERATE_SLOT_ID"),

		wrapVekPassword: (input: WrapPasswordSlotInput) =>
			send<PasswordSlotBlob>("CRYPTO_WRAP_PASSWORD_SLOT", slotPayload(input)),

		unwrapVekPassword: (input: UnwrapPasswordSlotInput) =>
			send<boolean>("CRYPTO_UNWRAP_PASSWORD_SLOT", {
				...slotPayload(input),
				verifierB64: input.verifierB64,
				wrapIvB64: input.wrapIvB64,
				wrappedVekB64: input.wrappedVekB64,
				...(input.replacesKey ? { replacesKey: true } : {}),
			} satisfies CryptoUnwrapPasswordSlot),

		verifyPasswordSlot: (input: VerifyPasswordSlotInput) =>
			send<boolean>("CRYPTO_VERIFY_PASSWORD_SLOT", {
				...slotPayload(input),
				verifierB64: input.verifierB64,
			} satisfies CryptoVerifyPasswordSlot),

		wrapVekWebauthn: (input: WrapWebauthnSlotInput) =>
			send<PasswordSlotBlob>("CRYPTO_WRAP_WEBAUTHN_SLOT", webauthnSlotPayload(input)),

		unwrapVekWebauthn: (input: UnwrapWebauthnSlotInput) =>
			send<boolean>("CRYPTO_UNWRAP_WEBAUTHN_SLOT", {
				...webauthnSlotPayload(input),
				verifierB64: input.verifierB64,
				wrapIvB64: input.wrapIvB64,
				wrappedVekB64: input.wrappedVekB64,
			} satisfies CryptoUnwrapWebauthnSlot),

		verifyWebauthnSlot: (input: VerifyWebauthnSlotInput) =>
			send<boolean>("CRYPTO_VERIFY_WEBAUTHN_SLOT", {
				...webauthnSlotPayload(input),
				verifierB64: input.verifierB64,
			} satisfies CryptoVerifyWebauthnSlot),

		unwrapVekTwoFactor: ({ password, payloadB64, secretB64 }) =>
			send<boolean>("CRYPTO_UNWRAP_TWO_FACTOR_SLOT", {
				password,
				payloadB64,
				secretB64,
			} satisfies CryptoUnwrapTwoFactorSlot),
		verifyTwoFactorPassword: (password, payloadB64) =>
			send<boolean | null>("CRYPTO_VERIFY_TWO_FACTOR_PASSWORD", {
				password,
				payloadB64,
			} satisfies CryptoVerifyTwoFactorPassword),
		rewrapTwoFactorSlots: (password, payloadsB64) =>
			send<(string | null)[]>("CRYPTO_REWRAP_TWO_FACTOR_SLOTS", {
				password,
				payloadsB64,
			} satisfies CryptoRewrapTwoFactorSlots),
		makeTwoFactorSlots: (password, factors) =>
			send<string[]>("CRYPTO_MAKE_TWO_FACTOR_SLOTS", {
				password,
				factors,
			} satisfies CryptoMakeTwoFactorSlots),
		readKeyFile: (text) =>
			send<KeyFile>("CRYPTO_READ_KEY_FILE", { text } satisfies CryptoReadKeyFile),

		encryptEntry: (plaintextJson) =>
			send<EncryptedPayload>("CRYPTO_ENCRYPT", { plaintextJson } satisfies CryptoEncrypt),
		encryptEntries: (plaintextJsons) =>
			send<EncryptedPayload[]>("CRYPTO_ENCRYPT_BATCH", {
				plaintextJsons,
			} satisfies CryptoEncryptBatch),
		decryptEntry: (payload) => send<string>("CRYPTO_DECRYPT", payload satisfies CryptoDecrypt),
		decryptEntries: (payloads) =>
			send<(string | null)[]>("CRYPTO_DECRYPT_BATCH", {
				entries: payloads,
			} satisfies CryptoDecryptBatch),
		encryptWithVek: (plaintext) =>
			send<VekEncrypted>("CRYPTO_ENCRYPT_OUTER", { plaintext } satisfies CryptoEncryptOuter),
		decryptWithVek: (iv, ciphertext) =>
			send<string>("CRYPTO_DECRYPT_OUTER", { iv, ciphertext } satisfies CryptoDecryptOuter),
		mailboxId: (groupKeyB64) =>
			send<string>("CRYPTO_MAILBOX_ID", { groupKeyB64 } satisfies CryptoMailboxId),
		mailboxSeal: (groupKeyB64, aad, plaintext) =>
			send<string>("CRYPTO_MAILBOX_SEAL", {
				groupKeyB64,
				aad,
				plaintext,
			} satisfies CryptoMailboxSeal),
		mailboxOpen: (groupKeyB64, aad, sealedB64) =>
			send<string>("CRYPTO_MAILBOX_OPEN", {
				groupKeyB64,
				aad,
				sealedB64,
			} satisfies CryptoMailboxOpen),

		// In a worker of this page's own, not the crypto host: see crypto/kdbx-open.ts.
		async openKdbx(input: OpenKdbxInput) {
			const opened = await openKdbxInWorker(input);
			return {
				entries: opened.entries,
				attachments: opened.attachments.map((bytes) => ({
					source: { kind: "blob" as const, blob: new Blob([bytes as BlobPart]) },
					size: bytes.length,
				})),
				release: async () => {},
			};
		},
		// The host writes the file into a handoff; it is read back here as a Blob and handed on
		// as a source read in slices, and the parked copy goes as soon as it is read.
		async saveKdbx(input: SaveKdbxInput) {
			const token = await dispatch<string>(
				"CRYPTO_SAVE_KDBX",
				{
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
				},
				vaultId,
				FILE_OP_TIMEOUT_MS,
			);
			const file = await readHandoff(token);
			await dropHandoff(token).catch(() => {});
			if (!file) throw new Error("the exported file is no longer staged");
			return fileSource(file);
		},

		// Portable vault (.bramble). Everything is already base64 except magicVersion, which
		// goes as number[] like the slot ops: sendMessage mangles a Uint8Array.
		sealPortableVault: (input: SealPortableVaultInput) =>
			send<PortableVaultBlob>("CRYPTO_SEAL_PORTABLE_VAULT", {
				entriesJson: input.entriesJson,
				password: input.password,
				magicVersion: Array.from(input.magicVersion),
			}),
		openPortableVault: (input: OpenPortableVaultInput) =>
			send<string | null>("CRYPTO_OPEN_PORTABLE_VAULT", {
				password: input.password,
				file: input.file,
				magicVersion: Array.from(input.magicVersion),
			}),
		openVaultBackup: (input: OpenVaultBackupInput) =>
			send<OpenedVaultBackup | null>("CRYPTO_OPEN_VAULT_BACKUP", {
				password: input.password,
				file: input.file,
				magicVersion: Array.from(input.magicVersion),
				entries: input.entries,
				files: input.files,
			}),

		passkeyMakeCredential: (rpId, userVerified) =>
			send<PasskeyRegistration>("CRYPTO_PASSKEY_MAKE", {
				rpId,
				userVerified,
			} satisfies CryptoPasskeyMake),
		passkeyGetAssertion: (rpId, privateKeyB64, alg, clientDataHashB64, userVerified) =>
			send<PasskeyAssertion>("CRYPTO_PASSKEY_GET", {
				rpId,
				privateKeyB64,
				alg,
				clientDataHashB64,
				userVerified,
			} satisfies CryptoPasskeyGet),
		passkeyImportPkcs8: (pkcs8B64) =>
			send<PasskeyImportResult>("CRYPTO_PASSKEY_IMPORT_PKCS8", {
				pkcs8B64,
			} satisfies CryptoPasskeyImportPkcs8),
		passkeyPrfEval: (secretB64, firstB64, secondB64) =>
			send<PasskeyPrfOutput>("CRYPTO_PASSKEY_PRF", {
				secretB64,
				firstB64,
				secondB64,
			} satisfies CryptoPasskeyPrf),
	};
}

export const extensionCrypto: CryptoAdapter = makeCrypto();
