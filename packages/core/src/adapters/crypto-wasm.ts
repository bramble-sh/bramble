// The CryptoAdapter method -> wasm-call mapping, declared once so every transport
// shares it: the mobile webview calls it in-process, the extension offscreen routes
// its CRYPTO_* messages through it. `getWasm` resolves the wasm module (lazily on
// mobile, the cached singleton in the offscreen). Lifecycle hooks fire on lock/unlock
// transitions; the subscription seams default to no-ops for transports (the offscreen)
// that don't surface session lifecycle. See CONTEXT.md and docs/cryptography.md.
//
// `withVault` binds it to a vault, whose key each call then names (docs/multiple-vaults.md,
// "Keeping several vaults open").

import type { VaultCrypto } from "../wasm";
import type { CryptoAdapter, ExternalLockCause } from "./crypto";

export interface CryptoAdapterHooks {
	/** Fired after a successful unlock (the vault's VEK is now loaded). */
	onUnlocked?: (vaultId?: string) => void;
	/** Fired after a vault closed, and with none after lock(), which closes them all.
	 * `othersOpen`: some are still open. */
	onLocked?: (vaultId?: string, othersOpen?: boolean) => void;
	/** Subscription seams the CryptoAdapter must expose; default to no-ops. They hear of the vault
	 * the adapter is bound to. */
	onExternalLock?: (cb: (cause?: ExternalLockCause) => void, vaultId?: string) => () => void;
	onExternalChange?: (cb: () => void, vaultId?: string) => () => void;
}

const noopSubscribe =
	(_cb: unknown, _vaultId?: string): (() => void) =>
	() => {};

export function buildCryptoAdapter(
	getWasm: () => Promise<VaultCrypto>,
	hooks: CryptoAdapterHooks = {},
	vaultId?: string,
): CryptoAdapter {
	const { onLocked } = hooks;
	const onUnlocked = () => hooks.onUnlocked?.(vaultId);
	return {
		withVault: (id) => buildCryptoAdapter(getWasm, hooks, id),
		...(vaultId === undefined
			? {}
			: {
					async closeVault() {
						const m = await getWasm();
						await m.close_vault(vaultId);
						onLocked?.(vaultId, (await m.open_vaults()).length > 0);
					},
				}),
		async generateVek() {
			// `await` the call itself (not just the module): the native plugin returns
			// a promise, and the hook must fire only after the VEK is actually loaded.
			await (await getWasm()).generate_vek(vaultId);
			onUnlocked();
		},
		async unlockWithVek(vekB64) {
			await (await getWasm()).unlock_with_vek(vekB64, vaultId);
			onUnlocked();
		},
		async rotateVek() {
			await (await getWasm()).rotate_vek(vaultId);
		},
		async lock() {
			await (await getWasm()).lock();
			onLocked?.();
		},
		async isLocked() {
			const m = await getWasm();
			if (vaultId !== undefined) return m.is_locked(vaultId);
			return (await m.is_locked()) && (await m.open_vaults()).length === 0;
		},
		onExternalLock: (cb) => (hooks.onExternalLock ?? noopSubscribe)(cb, vaultId),
		onExternalChange: (cb) => (hooks.onExternalChange ?? noopSubscribe)(cb, vaultId),

		async generateSalt() {
			return (await getWasm()).generate_salt();
		},
		async generateSlotId() {
			return (await getWasm()).generate_slot_id();
		},

		async wrapVekPassword(i) {
			return (await getWasm()).wrap_vek_password(
				i.password,
				i.saltB64,
				i.slotIdB64,
				i.magicVersion,
				vaultId,
			);
		},
		async unwrapVekPassword(i) {
			const ok = await (await getWasm()).unwrap_vek_password(
				i.password,
				i.saltB64,
				i.slotIdB64,
				i.verifierB64,
				i.wrapIvB64,
				i.wrappedVekB64,
				i.magicVersion,
				vaultId,
				i.sameTry,
			);
			if (ok) onUnlocked();
			return ok;
		},
		async verifyPasswordSlot(i) {
			return (await getWasm()).verify_password_slot(
				i.password,
				i.saltB64,
				i.slotIdB64,
				i.verifierB64,
				i.magicVersion,
			);
		},

		async wrapVekWebauthn(i) {
			return (await getWasm()).wrap_vek_webauthn(
				i.hmacSecretB64,
				i.slotIdB64,
				i.magicVersion,
				vaultId,
			);
		},
		async unwrapVekWebauthn(i) {
			const ok = await (await getWasm()).unwrap_vek_webauthn(
				i.hmacSecretB64,
				i.slotIdB64,
				i.verifierB64,
				i.wrapIvB64,
				i.wrappedVekB64,
				i.magicVersion,
				vaultId,
			);
			if (ok) onUnlocked();
			return ok;
		},
		async verifyWebauthnSlot(i) {
			return (await getWasm()).verify_webauthn_slot(
				i.hmacSecretB64,
				i.slotIdB64,
				i.verifierB64,
				i.magicVersion,
			);
		},

		async unwrapVekTwoFactor(i) {
			const ok = await (await getWasm()).two_factor_unlock(
				i.password,
				i.payloadB64,
				i.secretB64,
				vaultId,
				i.sameTry,
			);
			if (ok) onUnlocked();
			return ok;
		},
		async verifyTwoFactorPassword(password, payloadB64) {
			return (
				(await (await getWasm()).two_factor_password_matches(password, payloadB64, vaultId)) ?? null
			);
		},
		async rewrapTwoFactorSlots(password, payloadsB64) {
			return (await getWasm()).two_factor_rekey(password, payloadsB64, vaultId);
		},
		async makeTwoFactorSlots(password, factors) {
			return (await getWasm()).two_factor_make(password, factors, vaultId);
		},
		async readKeyFile(text) {
			return (await getWasm()).two_factor_key_file(text);
		},

		async encryptEntry(plaintextJson) {
			return (await getWasm()).encrypt_entry(plaintextJson, vaultId);
		},
		async encryptEntries(plaintextJsons) {
			const m = await getWasm();
			// As decryptEntries: one bridge call on native, an in-process loop on wasm.
			if (m.encrypt_entries) return m.encrypt_entries(plaintextJsons, vaultId);
			return Promise.all(plaintextJsons.map((json) => m.encrypt_entry(json, vaultId)));
		},
		async decryptEntry(p) {
			return (await getWasm()).decrypt_entry(p.ciphertext, p.iv, p.wrappedDek, p.dekIv, vaultId);
		},
		async decryptEntries(ps) {
			const m = await getWasm();
			// Native (mobile) exposes a batch that loops in-process and returns every
			// entry in a single bridge call — the big win over one call per entry. The
			// wasm module has no such method, so fall back to a per-entry loop; it runs
			// in-process there anyway, so there are no round-trips to save.
			if (m.decrypt_entries) return m.decrypt_entries(ps, vaultId);
			return Promise.all(
				ps.map((p) => m.decrypt_entry(p.ciphertext, p.iv, p.wrappedDek, p.dekIv, vaultId)),
			);
		},
		async encryptWithVek(plaintext) {
			return (await getWasm()).encrypt_with_vek(plaintext, vaultId);
		},
		async decryptWithVek(iv, ciphertext) {
			return (await getWasm()).decrypt_with_vek(iv, ciphertext, vaultId);
		},
		async mailboxId(groupKeyB64) {
			return (await getWasm()).mailbox_id(groupKeyB64, vaultId);
		},
		async mailboxSeal(groupKeyB64, aad, plaintext) {
			return (await getWasm()).mailbox_seal(groupKeyB64, aad, plaintext, vaultId);
		},
		async mailboxOpen(groupKeyB64, aad, sealedB64) {
			return (await getWasm()).mailbox_open(groupKeyB64, aad, sealedB64, vaultId);
		},

		async passkeyMakeCredential(rpId, userVerified) {
			return (await getWasm()).passkey_make_credential(rpId, userVerified);
		},
		async passkeyImportPkcs8(pkcs8B64) {
			return (await getWasm()).passkey_import_pkcs8(pkcs8B64);
		},
		async passkeyGetAssertion(rpId, privateKeyB64, alg, clientDataHashB64, userVerified) {
			return (await getWasm()).passkey_get_assertion(
				rpId,
				privateKeyB64,
				alg,
				clientDataHashB64,
				userVerified,
			);
		},
		async passkeyPrfEval(secretB64, firstB64, secondB64) {
			return (await getWasm()).passkey_prf_eval(secretB64, firstB64, secondB64);
		},

		async openKdbx(i) {
			const wasm = await getWasm();
			const opened = await wasm.open_kdbx4(i.file, i.password, i.keyfile, vaultId);
			return {
				entries: opened.entries,
				// Bytes from WASM become a Blob, which every webview's sealer takes; a native core
				// already wrote each to a file, which the native sealer reads from where it is.
				attachments: opened.attachments.map((a) =>
					a instanceof Uint8Array
						? { source: { kind: "blob" as const, blob: new Blob([a as BlobPart]) }, size: a.length }
						: { source: { kind: "path" as const, path: a.path, size: a.size }, size: a.size },
				),
				release: opened.release ?? (async () => {}),
			};
		},

		// Both are absent on a binding layer that hasn't been regenerated with the portable
		// vault calls yet (the mobile native module). Throwing a named error beats a
		// TypeError on undefined, and the UI gates on the capability before getting here.
		async sealPortableVault(i) {
			const wasm = await getWasm();
			if (!wasm.seal_portable_vault) throw new Error("Exporting a .bramble isn't available here.");
			return wasm.seal_portable_vault(i.entriesJson, i.password, i.magicVersion);
		},

		async openPortableVault(i) {
			const wasm = await getWasm();
			if (!wasm.open_portable_vault) throw new Error("Opening a .bramble isn't available here.");
			// undefined (not a throw) is the wrong-password answer, so the caller can tell
			// a bad password from a corrupt file.
			return (await wasm.open_portable_vault(i.password, i.file, i.magicVersion)) ?? null;
		},

		async openVaultBackup(i) {
			const wasm = await getWasm();
			if (!wasm.open_vault_backup) throw new Error("Opening a .bramble isn't available here.");
			return (
				(await wasm.open_vault_backup(
					i.password,
					i.file,
					i.magicVersion,
					i.entries,
					i.files,
					vaultId,
				)) ?? null
			);
		},
	};
}
