import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor, registerPlugin } from "@capacitor/core";
import { Device } from "@capacitor/device";
import { flagValue, subscribeFlags } from "@core/dev-flags";
import type { AutofillAdapter, IndexEntry } from "@core/index";
import type { GeneratorSettings } from "@core/util/password-gen";
import { ownAutoLockKey, readAutoLockMinutes } from "@core/vault/auto-lock-minutes";
import { anySwitchOn, PREF_AUTOFILL_QUICKTYPE, readSwitch } from "@core/vault/own-switches";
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
import { cryptoFor } from "./crypto";
import { mobileStorage } from "./storage";
import { onVaultClosed, onVaultStateChange, openVaults } from "./vault-session";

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
		/** Whether keyboard suggestions are on in any vault here. Off, every vault's login and code
		 * suggestions leave the store, not only this one's. */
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
	/** The device's keep-unlocked window, and those of the vaults with their own. */
	setKeepUnlocked(o: { minutes: number; vaults: Record<string, number> }): Promise<void>;
	/** Ends `vaultId`'s keep-unlocked session, or with none every one, so its next fill asks for auth. */
	lock(o?: { vaultId: string }): Promise<void>;
	/** Android: the vault the app has open, where the autofill screens start. */
	opened(o: { vaultId: string }): Promise<void>;
	/** Whether the autofill screens may have several vaults open at once. */
	setSeveralVaults(o: { on: boolean }): Promise<void>;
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
				await endSession(vaultId);
				return;
			}
			await Bridge.clear({ vaultId });
		},
		withVault: (id) => mobileAutofillFor(id),
	};
}

async function syncBundle(entries: IndexEntry[], vaultId: string): Promise<void> {
	// QuickType identities (cleartext usernames + domains) only when the user opted in.
	const quickType = await readSwitch(mobileStorage, PREF_AUTOFILL_QUICKTYPE, vaultId);
	const m = buildProviderMirror(entries, { quickType });
	const crypto = cryptoFor(vaultId);
	// Encrypt the whole list under the VEK. The extension can read no entry data
	// (names, usernames, passwords) until the user authenticates and it can decrypt
	// this. Nothing about the vault is in the App Group in cleartext.
	const enc = await crypto.encryptWithVek(JSON.stringify(m.credentials));
	// Passkeys ride a second VEK-encrypted blob (private keys never at rest in clear).
	const encPk = await crypto.encryptWithVek(JSON.stringify(m.passkeys));
	// Cards and identities a third, for Insert.
	const encItems = await crypto.encryptWithVek(JSON.stringify(m.items));
	const picker = await readPickerView(vaultId);
	await Bridge.sync({
		iv: enc.iv,
		ciphertext: enc.ciphertext,
		// Which vault this copy is: the extension opens it with that vault's Face ID item and session.
		vaultId,
		vaultColor: picker.color,
		vaultName: picker.name,
		listedVaultIds: picker.listed,
		suggestLogins: quickType || (await anySwitchOn(mobileStorage, PREF_AUTOFILL_QUICKTYPE)),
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

/** The AutoFill extension's window for an auto-lock timeout: "Immediately" is 0, no window and auth
 * on every fill; "Never" is -1, which never ends. */
const keepUnlockedWindow = (minutes: number): number =>
	minutes < 0 ? 0 : minutes > 0 ? minutes : -1;

/** What every view of the adapter shares; `mobileAutofillFor` adds what depends on the vault. */
type SharedAdapter = Omit<AutofillAdapter, "setIndex" | "clearProviderData" | "withVault">;

const mobileAutofillShared: SharedAdapter = {
	async clearIndex() {
		// Deliberately a no-op on iOS. The bundle is VEK-encrypted (unreadable at rest)
		// and must survive app lock so the provider can still unlock + fill on its own.
		// setIndex overwrites it when entries change.
	},
	async autoLockChanged() {
		const minutes = keepUnlockedWindow(await readAutoLockMinutes(mobileStorage));
		const vaults: Record<string, number> = {};
		for (const { id } of parseRegistry(await mobileStorage.getMeta(VAULT_REGISTRY_KEY)).vaults) {
			const own = await mobileStorage.getMeta<number>(ownAutoLockKey(id));
			if (own !== undefined) vaults[id] = keepUnlockedWindow(own);
			// Android's autofill reads the settings itself, at its next request: a session "Immediately" ends
			// must not be there for a setting picked before that.
			if (!isIos && (vaults[id] ?? minutes) === 0) await Bridge.lock({ vaultId: id });
		}
		if (isIos) await Bridge.setKeepUnlocked({ minutes, vaults });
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

/** End `vaultId`'s session in the provider, or every one. */
const endSession = (vaultId?: string): Promise<void> =>
	vaultId ? Bridge.lock({ vaultId }) : Bridge.lock();

/** End the session of every vault with no timeout that isn't open here. Closing the app is what locks
 * one, but the provider can't see that, and nothing else would end it. */
async function endLockedSessions(): Promise<void> {
	const [open, registry] = await Promise.all([
		openVaults(),
		mobileStorage.getMeta(VAULT_REGISTRY_KEY),
	]);
	for (const { id } of parseRegistry(registry).vaults) {
		if (!open.includes(id) && (await readAutoLockMinutes(mobileStorage, id)) === 0)
			await endSession(id);
	}
}

/** Lock the provider when the user locks the app, and for one vault when only that is locked: it may
 * have others open, with an unlock of its own. A vault with no timeout that is locked here is locked
 * there each time the app is opened. Not on an auto-lock timeout. Returns an unsubscribe.
 * The provider times out on its own after the same setting, counting fills as activity, which the
 * app's timer can't see: ending it here logged autofill out mid-use whenever the app was opened. */
export function startAutofillLockSync(): () => void {
	const appOpened = () => void endLockedSessions().catch(() => {});
	appOpened();
	const resume = CapacitorApp.addListener("resume", appOpened);
	const stops = [
		() => void resume.then((h) => h.remove()),
		onVaultStateChange((locked, cause, vaultId) => {
			if (locked && cause !== "auto") void endSession(vaultId).catch(() => {});
		}),
		onVaultClosed((vaultId, cause) => {
			if (cause !== "auto") void endSession(vaultId).catch(() => {});
		}),
	];
	return () => {
		for (const stop of stops) stop();
	};
}

/** Tell the phone's autofill screens, which read no flags, whether several vaults may be open. Until
 * told, they keep to one. Returns an unsubscribe. */
export function startSeveralVaultsSync(): () => void {
	const tell = () => {
		if (isIos || isAndroid)
			void Bridge.setSeveralVaults({ on: flagValue("severalVaults") }).catch(() => {});
	};
	tell();
	return subscribeFlags(tell);
}
