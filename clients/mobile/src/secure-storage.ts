import { type DataType, KeychainAccess, SecureStorage } from "@aparajita/capacitor-secure-storage";

// Keychain (iOS) / Keystore-backed encrypted store (Android) for high-value secrets
// that must NOT sit in @capacitor/preferences (plaintext UserDefaults/SharedPreferences):
// the sync device private key today, and the biometric-gated VEK-wrapping key next.
// The plugin serializes objects, so values round-trip as-is.
//
// Items stay on this device: a backup restored onto another phone doesn't bring them, so that phone
// can't take this one's place in a sync group. Android's Keystore keys never leave the device
// anyway. Items written before were readable after such a restore; they sit under the plain key and
// move on first read, the old copy removed only once the new one reads back.

const ACCESS = KeychainAccess.whenUnlockedThisDeviceOnly;
const bound = (key: string) => `${key}.thisDevice`;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function move<T>(key: string): Promise<T | null> {
	const value = (await SecureStorage.get(key)) as T | null;
	if (value === null) return null;
	try {
		await SecureStorage.set(bound(key), value as DataType, undefined, undefined, ACCESS);
		if (same(await SecureStorage.get(bound(key)), value)) await SecureStorage.removeItem(key);
	} catch {
		// The old copy still works; the next read tries again.
	}
	return value;
}

export const secureStorage = {
	async get<T>(key: string): Promise<T | null> {
		const value = (await SecureStorage.get(bound(key))) as T | null;
		return value ?? move<T>(key);
	},
	async set(key: string, value: unknown): Promise<void> {
		await SecureStorage.set(bound(key), value as DataType, undefined, undefined, ACCESS);
		// Removing an absent item can reject.
		await SecureStorage.removeItem(key).catch(() => {});
	},
	async remove(key: string): Promise<void> {
		await Promise.all([SecureStorage.removeItem(bound(key)), SecureStorage.removeItem(key)]);
	},
};
