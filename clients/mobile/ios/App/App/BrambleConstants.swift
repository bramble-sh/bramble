import Foundation
import Security

// Single source of truth for the cross-process autofill + biometric identifiers. The main
// app (AutofillBridge, BiometricVault) WRITES these and the AutoFill extension READS them,
// so they must match byte-for-byte across both targets - this file is compiled into the App
// AND the AutoFillProbe target (see scripts/add-native-crypto.rb). The App Group and the
// Keychain access group also appear in the .entitlements files and must agree with them.
enum BrambleVault {
	// App Group container shared by the app and the AutoFill extension.
	static let appGroup = "group.app.bramble.mobile"
	// Shared Keychain access group, shared by the app and the AutoFill extension. This MUST equal
	// the resolved keychain-access-groups entitlement ($(AppIdentifierPrefix)app.bramble.mobile.shared)
	// so both targets address the same item. Hardcoded to the signing team's App ID Prefix:
	// resolving it at runtime via a Keychain probe proved unreliable (the probe's own group-less
	// read fails to find its item on device, so it returned an un-prefixed group and the write hit
	// errSecMissingEntitlement / -34018). Verified against `codesign -d --entitlements` on the
	// archive. If the signing team ever changes, update this to match the new $(AppIdentifierPrefix).
	static let accessGroup = "BHGR3PP64J.app.bramble.mobile.shared"

	// Keychain item: the biometric-gated VEK cache (BiometricVault writes, extension reads).
	static let biometricService = "app.bramble.mobile.biometric-vault"
	static let vekAccount = "vek"
	// Keychain item: the keep-unlocked session VEK (device-unlock gated, time-limited).
	static let sessionService = "app.bramble.mobile.autofill-session"

	/// Of the sessions' Keychain accounts, those with no window: neither the vault's own (`vaults`) nor,
	/// for a vault without one, the device's (`minutes`). An account that names no vault has none.
	static func endedSessions(_ accounts: [String], minutes: Int, vaults: [String: Int]) -> [String] {
		accounts.filter { account in
			let prefix = "\(vekAccount):"
			guard account.hasPrefix(prefix) else { return true }
			return (vaults[String(account.dropFirst(prefix.count))] ?? minutes) == 0
		}
	}

	/// Whether a session last used at `at`, while the phone's start was `boot`, is still open. `minutes` is
	/// its window: 0 for none, negative for one with no timeout. None outlives a restart, which closes the
	/// app too. The phone corrects its clock now and then, and the start it reports moves by as much, so
	/// one within a minute is the same. A start that isn't known counts as another.
	static func sessionLive(minutes: Int, at: Double, boot: Double?, now: Double, bootNow: Double?) -> Bool {
		guard minutes != 0, let boot, let bootNow, abs(bootNow - boot) < 60 else { return false }
		return minutes < 0 || now - at <= Double(minutes) * 60
	}

	/// When the phone started, in seconds since 1970.
	static func bootTime() -> Double? {
		var start = timeval()
		var size = MemoryLayout<timeval>.stride
		guard sysctlbyname("kern.boottime", &start, &size, nil, 0) == 0, start.tv_sec > 0 else { return nil }
		return Double(start.tv_sec) + Double(start.tv_usec) / 1_000_000
	}

	// App Group keys: the keep-unlocked window, and whether the biometric VEK item was armed with a
	// passcode-accepting gate (.userPresence) rather than biometry-only (.biometryCurrentSet), per
	// vault (`<key>:<vaultId>`). The ACL is what actually enforces the latter; the extension reads
	// the flag only to label its unlock button honestly.
	static let keepUnlockedKey = "autofill.keepUnlockedMinutes"
	// Each vault's own window, {vaultId: minutes}; one not in it goes by the key above.
	static let keepUnlockedVaultsKey = "autofill.keepUnlockedMinutesByVault"
	static let biometricPasscodeFallbackKey = "autofill.biometricPasscodeFallback"
	// Each vault's copy is a file, autofill/<vaultId>.json (AutofillCopies). Builds before kept one
	// vault's in these App Group keys, which the extension reads until the app writes a copy, and
	// the first write removes: the VEK-encrypted login bundle, the password slot, the passkeys,
	// Insert's items, the seal key, and the vault's id, colour and name.
	static let bundleKey = "autofill.bundle"
	static let slotKey = "autofill.slot"
	static let passkeyBundleKey = "autofill.passkeys"
	static let itemsKey = "autofill.items"
	static let sealKeyKey = "autofill.sealKey"
	static let bundleVaultKey = "autofill.bundleVaultId"
	static let bundleVaultColorKey = "autofill.bundleVaultColor"
	static let bundleVaultNameKey = "autofill.bundleVaultName"
	// The vault a sheet unlocked last and when, in milliseconds ({"vaultId", "at"}): a request that
	// names no vault starts on it, unless the app has written a copy since.
	static let openedVaultKey = "autofill.openedVault"
	// The app's `severalVaults` flag: whether a sheet may have several vaults open at once.
	static let severalVaultsKey = "autofill.severalVaults"
	// Where builds before AppGroupHandoff's file queues kept the minted-passkey and fill-and-save
	// handoffs; AppGroupHandoff drains them once.
	static let pendingPasskeysKey = "autofill.pendingPasskeys"
	static let pendingAssociationsKey = "autofill.pendingAssociations"
	// Settings' Text size when it is a step rather than System, as a Double (1 is the default
	// size); absent for System. The app writes it, and the extension draws at it.
	static let textSizeKey = "display.textSize"
	// The app's generator settings (not secret), for the passwords the extension makes.
	static let generatorKey = "autofill.generator"
	// Keychain item: the extension's note of the logins it filled in the last few minutes, as MACs
	// under a key kept in the same item (RecentFills).
	static let recentFillsService = "app.bramble.mobile.autofill-recent-fills"

}
