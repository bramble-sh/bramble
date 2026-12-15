import { Capacitor, registerPlugin } from "@capacitor/core";
import { Device } from "@capacitor/device";
import { PREF_AUTOFILL_QUICKTYPE } from "@core/hooks/usePrefs";
import type { AutofillAdapter, IndexEntry } from "@core/index";
import type { GeneratorSettings } from "@core/util/password-gen";
import {
	buildProviderMirror,
	type OneTimeCodeIdentity,
	type PasskeyIdentity,
	passwordSlotPayload,
	type QuickTypeIdentity,
	type SlotPayload,
} from "@core/vault/provider-mirror";
import type { VaultColor } from "@core/vault/vault-colors";
import { parseRegistry, providerVault, VAULT_REGISTRY_KEY } from "@core/vault/vault-registry";
import { decodeVaultBlob } from "@core/vault-format";
import { mobileCrypto } from "./crypto";
import { mobileStorage } from "./storage";
import { onVaultStateChange } from "./vault-session";

// System autofill on mobile is the native iOS Credential Provider extension, not the
// webview. This adapter is the main-app side of that bridge. To keep Bramble's "nothing
// readable without authenticating" guarantee, the ENTIRE login list (names, usernames,
// passwords) is encrypted under the VEK before it is written to the shared App Group, so
// the extension reveals nothing until the user unlocks it. We also share the password
// SLOT (non-secret vault-header data: salt + verifier + the AES-wrapped VEK) so the
// extension can unlock itself with the master password. No cleartext entry data reaches
// the App Group. The OS QuickType identity store (usernames + domains, no passwords) is
// populated ONLY when the user opts into keyboard suggestions; off by default since those
// identities surface before auth. Android's autofill service reads the vault file itself.

interface AutofillBridgePlugin {
	// `iv`/`ciphertext` are encryptWithVek over the JSON login list (see AutofillEntry).
	// `identities`, when present and non-empty, populate the OS QuickType bar; an empty
	// (or omitted) list clears it. `passkeyIv`/`passkeyCiphertext` are encryptWithVek over
	// the JSON passkey list; `passkeyIdentities` register them with the OS credential store.
	sync(o: {
		iv: string;
		ciphertext: string;
		/** The vault this bundle was encrypted for: the extension keeps a copy per vault. */
		vaultId: string;
		/** That vault's colour, so the extension is in its tint as the app is; none is Bramble's own. */
		vaultColor?: VaultColor;
		/** That vault's name as the app shows it, for the sheets and their vault menu. */
		vaultName?: string;
		/** The vaults the picker lists: a copy of any other vault is pruned. */
		listedVaultIds: string[];
		/** Whether keyboard suggestions are on. Off, every vault's login and code suggestions leave the
		 * store, not only this one's. */
		suggestLogins: boolean;
		slot?: SlotPayload;
		identities?: QuickTypeIdentity[];
		oneTimeCodeIdentities?: OneTimeCodeIdentity[];
		passkeyIv?: string;
		passkeyCiphertext?: string;
		passkeyIdentities?: PasskeyIdentity[];
		/** encryptWithVek over the JSON card and identity list, for Insert. */
		itemsIv?: string;
		itemsCiphertext?: string;
	}): Promise<void>;
	setGenerator(o: { settings: GeneratorSettings }): Promise<void>;
	/** The name and colour again, for a change made after the copy; kept only if there is a copy of
	 * `vaultId`. */
	setVaultIdentity(o: {
		vaultId: string;
		vaultName?: string;
		vaultColor?: VaultColor;
	}): Promise<void>;
	/** Erase `vaultId`'s copy, or with none every copy. */
	clear(o: { vaultId?: string }): Promise<void>;
	setKeepUnlocked(o: { minutes: number }): Promise<void>;
	/** Ends every keep-unlocked session, so the next fill asks for auth. */
	lock(): Promise<void>;
	/** Android: the vault the app has open, where the autofill screens start. */
	opened(o: { vaultId: string }): Promise<void>;
}

// Normalize a stored hostname to a bare registrable host for QuickType matching
// (lowercase, drop a leading "www."), mirroring the extension's normalizeHost.
const Bridge = registerPlugin<AutofillBridgePlugin>("AutofillBridge");
const isIos = Capacitor.getPlatform() === "ios";
const isAndroid = Capacitor.getPlatform() === "android";

// The password slot from the bundle's vault, so the extension can run Argon2id and unwrap the
// VEK from the master password. Must be the same vault as the entries (encrypted under its VEK),
// else master-password unlock yields the wrong VEK and can't decrypt the bundle. Non-secret (the
// wrappedVek stays AES-encrypted). Returns undefined for a passwordless vault or an unreadable blob.
async function readPasswordSlot(vaultId: string): Promise<SlotPayload | undefined> {
	try {
		return passwordSlotPayload(decodeVaultBlob(await mobileStorage.readVaultBlob(vaultId)));
	} catch {
		return undefined;
	}
}

/** What the copy says of the vault, and the vaults the picker lists (providerVault). */
async function readPickerView(vaultId: string) {
	return providerVault(parseRegistry(await mobileStorage.getMeta(VAULT_REGISTRY_KEY)), vaultId);
}

/** The adapter, for `vaultId` when there is one: only then does the iOS extension get a copy, or
 * Android's autofill screens learn which vault the app opened. */
function mobileAutofillFor(vaultId?: string): AutofillAdapter {
	return {
		...mobileAutofillShared,
		async setIndex(entries) {
			if (!vaultId) return;
			if (isIos) await syncBundle(entries, vaultId);
			else if (isAndroid) await Bridge.opened({ vaultId });
		},
		async clearProviderData() {
			// The vault is gone, so its copy must go with it: bundle, slot, passkeys and the OS
			// identities are otherwise an openable copy of a vault the user deleted. Android keeps no
			// copy (its service reads the vault file), only the keep-unlocked session.
			if (!isIos) {
				await Bridge.lock();
				return;
			}
			await Bridge.clear({ vaultId });
		},
		withVault: (id) => mobileAutofillFor(id),
	};
}

async function syncBundle(entries: IndexEntry[], vaultId: string): Promise<void> {
	// QuickType identities (cleartext usernames + domains) only when the user opted in.
	const quickType = (await mobileStorage.getMeta<boolean>(PREF_AUTOFILL_QUICKTYPE)) === true;
	const m = buildProviderMirror(entries, { quickType });
	// Encrypt the whole list under the VEK. The extension can read no entry data
	// (names, usernames, passwords) until the user authenticates and it can decrypt
	// this. Nothing about the vault is in the App Group in cleartext.
	const enc = await mobileCrypto.encryptWithVek(JSON.stringify(m.credentials));
	// Passkeys ride a second VEK-encrypted blob (private keys never at rest in clear).
	const encPk = await mobileCrypto.encryptWithVek(JSON.stringify(m.passkeys));
	// Cards and identities a third, for Insert.
	const encItems = await mobileCrypto.encryptWithVek(JSON.stringify(m.items));
	const picker = await readPickerView(vaultId);
	await Bridge.sync({
		iv: enc.iv,
		ciphertext: enc.ciphertext,
		// Which vault this copy is: the extension opens it with that vault's Face ID item and session.
		vaultId,
		vaultColor: picker.color,
		vaultName: picker.name,
		listedVaultIds: picker.listed,
		suggestLogins: quickType,
		slot: await readPasswordSlot(vaultId),
		identities: m.identities,
		oneTimeCodeIdentities: m.oneTimeCodeIdentities,
		passkeyIv: encPk.iv,
		passkeyCiphertext: encPk.ciphertext,
		passkeyIdentities: m.passkeyIdentities,
		itemsIv: encItems.iv,
		itemsCiphertext: encItems.ciphertext,
	});
}

/** What every view of the adapter shares; `mobileAutofillFor` adds what depends on the vault. */
type SharedAdapter = Omit<AutofillAdapter, "setIndex" | "clearProviderData" | "withVault">;

const mobileAutofillShared: SharedAdapter = {
	async clearIndex() {
		// Deliberately a no-op on iOS. The bundle is VEK-encrypted (unreadable at rest)
		// and must survive app lock so the provider can still unlock + fill on its own.
		// setIndex overwrites it when entries change.
	},
	async setKeepUnlocked(minutes) {
		// How long the autofill extension may stay unlocked without re-auth. minutes=0
		// disables it and clears any live session. iOS-only.
		if (!isIos) return;
		await Bridge.setKeepUnlocked({ minutes });
	},
	async setGenerator(settings) {
		if (!isIos) return;
		await Bridge.setGenerator({ settings });
	},
	async setVaultIdentity(vaultId, { name, color }) {
		if (!isIos) return;
		await Bridge.setVaultIdentity({ vaultId, vaultName: name, vaultColor: color });
	},
	async inlineSuggestionsAvailable() {
		// Gate on OS support, not the active keyboard (iOS always; Android 11+ has the inline API).
		// An inert toggle on a non-inline keyboard beats an undiscoverable one - github #19.
		if (isIos) return true;
		try {
			return ((await Device.getInfo()).androidSDKVersion ?? 0) >= 30;
		} catch {
			return true;
		}
	},
	async query() {
		// The in-webview UI never serves OS autofill; the native provider does.
		return { logins: [], cards: [], otps: [], locked: true };
	},
	async fetchFill() {
		throw new Error("system autofill is handled by the native iOS provider, not the webview");
	},
};

export const mobileAutofill: AutofillAdapter = mobileAutofillFor();

/** Lock the provider whenever the app locks, except on an auto-lock timeout. Returns an unsubscribe.
 * The provider times out on its own after the same setting, counting fills as activity, which the
 * app's timer can't see: ending it here logged autofill out mid-use whenever the app was opened. */
export function startAutofillLockSync(): () => void {
	return onVaultStateChange((locked, cause) => {
		if (locked && cause !== "auto") void Bridge.lock().catch(() => {});
	});
}
