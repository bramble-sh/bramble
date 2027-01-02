import { syncKeyFor } from "../sync/sync-keys";

// How long a vault goes unused before it locks, in minutes: -1 as soon as the app is left, 0 never.
// A vault may have its own; one without follows the device's. Every app's lock reads it this way,
// the native ones too (autolock.rs, KeepUnlockedStore.kt, CredentialProviderViewController.swift).
// See docs/multiple-vaults.md, "What locks".

/** The device's timeout. A vault's own is at `<key>:<vaultId>`. */
export const PREF_AUTOLOCK_MINUTES = "pref.autoLockMinutes";
export const DEFAULT_AUTOLOCK_MINUTES = 15;

export const ownAutoLockKey = (vaultId: string): string =>
	syncKeyFor(PREF_AUTOLOCK_MINUTES, vaultId);

const asMinutes = (stored: unknown): number | undefined =>
	typeof stored === "number" && Number.isFinite(stored) ? stored : undefined;

/** The timeout that applies, from the vault's own stored value and the device's. */
export const autoLockMinutes = (own: unknown, device: unknown): number =>
	asMinutes(own) ?? asMinutes(device) ?? DEFAULT_AUTOLOCK_MINUTES;

/** `vaultId`'s timeout, or with none the device's. */
export async function readAutoLockMinutes(
	storage: { getMeta<T>(key: string): Promise<T | undefined> },
	vaultId?: string | null,
): Promise<number> {
	const [own, device] = await Promise.all([
		vaultId ? storage.getMeta(ownAutoLockKey(vaultId)) : undefined,
		storage.getMeta(PREF_AUTOLOCK_MINUTES),
	]);
	return autoLockMinutes(own, device);
}
