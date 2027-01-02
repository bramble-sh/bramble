// Desktop autofill. Filling a browser form goes through the paired extension over the local
// socket; auto-type into native apps is phase 5. Both sit behind this adapter, so nothing in
// @core changes when the second one lands. See docs/desktop-port.md.

import type {
	AutofillAdapter,
	FillPayload,
	IndexEntry,
	QueryResult,
} from "@core/adapters/autofill";
import { anySwitchOn, PREF_AUTOFILL_QUICKTYPE, readSwitch } from "@core/vault/own-switches";
import { buildProviderMirror, passwordSlotPayload } from "@core/vault/provider-mirror";
import type { SshKeyForAgent } from "@core/vault/ssh-keys";
import { parseRegistry, providerVault, VAULT_REGISTRY_KEY } from "@core/vault/vault-registry";
import { decodeVaultBlob } from "@core/vault-format";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { cryptoFor } from "./crypto";
import { desktopStorage } from "./storage";

const onMac = () =>
	typeof navigator !== "undefined" && /Macintosh|Mac OS X/.test(navigator.userAgent);

/** What the copy says of the vault and the vaults the picker lists (providerVault). */
async function pickerView(vaultId: string) {
	return providerVault(parseRegistry(await desktopStorage.getMeta(VAULT_REGISTRY_KEY)), vaultId);
}

/**
 * The macOS AutoFill extension's copy of the vault, the iOS mirror's shape: logins and passkeys
 * encrypted under the VEK, the password slot so it can unlock on its own, and the identities
 * the OS lists. See docs/macos-credential-provider.md.
 */
async function mirrorForProvider(entries: IndexEntry[], vaultId: string): Promise<void> {
	const quickType = await readSwitch(desktopStorage, PREF_AUTOFILL_QUICKTYPE, vaultId);
	const m = buildProviderMirror(entries, { quickType, includeUnlockKeys: true });
	const crypto = cryptoFor(vaultId);
	const enc = await crypto.encryptWithVek(JSON.stringify(m.credentials));
	const encPk = await crypto.encryptWithVek(JSON.stringify(m.passkeys));
	const picker = await pickerView(vaultId);
	const slot = await desktopStorage
		.readVaultBlob(vaultId)
		.then((blob) => passwordSlotPayload(decodeVaultBlob(blob)))
		.catch(() => undefined);
	await invoke<void>("autofill_provider_set", {
		mirror: {
			iv: enc.iv,
			ciphertext: enc.ciphertext,
			vaultId,
			vaultName: picker.name,
			// The sheet draws in the vault's tint, as the app does; none is Bramble's own.
			vaultColor: picker.color,
			// Off in every vault, every vault's login and code suggestions leave macOS.
			suggestLogins: quickType || (await anySwitchOn(desktopStorage, PREF_AUTOFILL_QUICKTYPE)),
			listedVaultIds: picker.listed,
			slot,
			passkeyIv: encPk.iv,
			passkeyCiphertext: encPk.ciphertext,
			identities: m.identities,
			oneTimeCodeIdentities: m.oneTimeCodeIdentities,
			passkeyIdentities: m.passkeyIdentities,
		},
	});
}

/** The adapter for one vault's entries. Without an id there is nothing to file them under. */
function desktopAutofillFor(vaultId?: string): AutofillAdapter {
	return {
		// @core already pushes on unlock and clears on lock, which is exactly when the browser
		// link's answers should start and stop being available, so no new plumbing was needed to
		// keep the two in step. The index goes to the Rust side rather than staying in this
		// window: the socket is served there, and a window the user closed must not take the
		// browser link down with it.
		setIndex: async (entries) => {
			if (!vaultId) return;
			// The browser link never sees the unlock key; the AutoFill extension below does.
			await invoke<void>("link_set_index", {
				vaultId,
				entries: entries.filter((e) => e.type !== "unlock-key"),
			});
			// A failed mirror must not take the browser link with it; the next change retries.
			if (onMac())
				await mirrorForProvider(entries, vaultId).catch((e) =>
					console.warn("[autofill] mirror:", e),
				);
		},
		// The app's SSH agent: only from a vault-scoped view, so the keys always name their vault.
		...(vaultId
			? {
					setSshKeys: async (keys: SshKeyForAgent[]) => {
						const picker = await pickerView(vaultId);
						await invoke<void>("ssh_agent_set_keys", {
							vaultId,
							vaultName: picker.name ?? "",
							listedVaultIds: picker.listed,
							keys,
						}).catch((e) => console.warn("[ssh-agent] keys not sent:", e));
					},
				}
			: {}),
		withVault: (id) => desktopAutofillFor(id),
		// Below sign-in fields in Safari, from the logins macOS holds for the AutoFill extension.
		inlineSuggestionsAvailable: async () => onMac(),
		onProviderEnabled: (callback) => {
			let stop: (() => void) | null = null;
			let gone = false;
			void listen("autofill-provider-enabled", () => callback()).then((un) => {
				if (gone) un();
				else stop = un;
			});
			return () => {
				gone = true;
				stop?.();
			};
		},
		// The mirror stays on lock, as on iOS: it is VEK-encrypted, and the extension unlocks on its own.
		clearIndex: async () => {
			if (vaultId) await invoke<void>("link_clear_index", { vaultId });
		},
		clearProviderData: async () => {
			if (!vaultId) return;
			await invoke<void>("autofill_provider_clear", { vaultId });
			await invoke<void>("ssh_agent_forget_vault", { vaultId });
		},

		query: async (): Promise<QueryResult> => ({
			logins: [],
			cards: [],
			otps: [],
			locked: false,
		}),

		fetchFill: (): Promise<FillPayload> => {
			throw new Error("Autofill is not wired on desktop yet");
		},
	};
}

export const desktopAutofill: AutofillAdapter = desktopAutofillFor();
