import type { StorageAdapter } from "../adapters/storage";
import { syncKeyFor } from "../sync/sync-keys";
import { parseRegistry, VAULT_REGISTRY_KEY } from "./vault-registry";

// Four switches that act on a vault's data, so each vault has its own, at `<key>:<vaultId>`. All
// are off by default. They used to be the device's: `carrySwitchesToVaults` gives that value to
// every vault here once, then drops it, so a vault made later starts with them off. What reads one
// before the app has run (the extension's background, Android's autofill) goes by the device's.

export const PREF_BREACH_CHECK = "pref.breachCheckEnabled";
// macOS and iOS: give the OS the usernames and sites, so logins show below a sign-in field or above
// the keyboard before unlock. On Android, suggestions on the keyboard; read by
// BrambleAutofillService.kt.
export const PREF_AUTOFILL_QUICKTYPE = "pref.autofillQuickType";
// Android: filling a login that has an authenticator key copies its code too (#99). Off by
// default, since it puts a secret on the clipboard. Read natively by TotpCopy.kt.
export const PREF_COPY_TOTP_ON_FILL = "pref.copyTotpOnFill";
// Extension only: an unlocked vault counts as confirming it's you for passkey sign-ins, so a site
// that checks doesn't ask again until the vault locks. Read by the background
// (webauthn-provider.ts); see docs/passkey-provider.md.
export const PREF_PASSKEY_CONFIRM_ONCE = "pref.passkeyConfirmOncePerUnlock";

export const OWN_SWITCHES: readonly string[] = [
	PREF_BREACH_CHECK,
	PREF_AUTOFILL_QUICKTYPE,
	PREF_COPY_TOTP_ON_FILL,
	PREF_PASSKEY_CONFIRM_ONCE,
];

type Meta = Pick<StorageAdapter, "getMeta" | "setMeta" | "removeMeta">;

/** The switch that applies, from the vault's own stored value and the device's from before. */
export const ownSwitch = (own: unknown, device: unknown): boolean =>
	typeof own === "boolean" ? own : device === true;

/** `vaultId`'s switch. */
export async function readSwitch(
	storage: Pick<Meta, "getMeta">,
	key: string,
	vaultId?: string,
): Promise<boolean> {
	const [own, device] = await Promise.all([
		vaultId ? storage.getMeta(syncKeyFor(key, vaultId)) : undefined,
		storage.getMeta(key),
	]);
	return ownSwitch(own, device);
}

const vaultIds = async (storage: Pick<Meta, "getMeta">) =>
	parseRegistry(await storage.getMeta(VAULT_REGISTRY_KEY)).vaults.map((v) => v.id);

/** Whether any vault here has the switch on. */
export async function anySwitchOn(storage: Pick<Meta, "getMeta">, key: string): Promise<boolean> {
	const on = await Promise.all((await vaultIds(storage)).map((id) => readSwitch(storage, key, id)));
	return on.includes(true);
}

/** Give every vault here the device's switches, where it has none of its own, and drop them. */
export async function carrySwitchesToVaults(storage: Meta): Promise<void> {
	const ids = await vaultIds(storage);
	if (ids.length === 0) return;
	for (const key of OWN_SWITCHES) {
		const device = await storage.getMeta(key);
		if (device === undefined) continue;
		if (device === true)
			for (const id of ids) {
				const own = syncKeyFor(key, id);
				if ((await storage.getMeta(own)) === undefined) await storage.setMeta(own, true);
			}
		await storage.removeMeta(key);
	}
}
