import AuthenticationServices
import Capacitor
import Foundation
import Security

// Local Capacitor plugin (main-app side) bridging the unlocked vault's login list to the
// OS credential provider. The whole list (names, usernames, passwords) arrives already
// encrypted under the VEK and is stored as an opaque blob in the shared App Group, one copy
// per vault (AutofillCopies), so the extension reveals nothing about a vault until the user
// authenticates and can decrypt it. Each copy also holds the (non-secret) password slot so
// the extension can unlock itself with the master password. No cleartext entry data lands
// in the App Group. The OS
// QuickType identity store (usernames + domains, no passwords) is populated only when the
// user opts into keyboard suggestions; off by default. docs/mobile-port.md.
@objc(AutofillBridgePlugin)
public class AutofillBridgePlugin: CAPPlugin, CAPBridgedPlugin {
	public let identifier = "AutofillBridgePlugin"
	public let jsName = "AutofillBridge"
	public let pluginMethods: [CAPPluginMethod] = [
		CAPPluginMethod(name: "sync", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "setKeepUnlocked", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "lock", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "setSeveralVaults", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "consumePendingPasskeys", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "restorePendingPasskeys", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "consumePendingAssociations", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "restorePendingAssociations", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "peekPendingLogins", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "removePendingLogins", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "setGenerator", returnType: CAPPluginReturnPromise),
		CAPPluginMethod(name: "setVaultIdentity", returnType: CAPPluginReturnPromise),
	]

	// Shared identifiers (App Group, Keychain group, keys) live in BrambleVault, compiled
	// into both this target and the AutoFill extension so the two processes can't drift.

	// One vault's copy for the extension (AutofillCopies): iv/ciphertext = encryptWithVek over the JSON
	// login list, opaque without the VEK, with the vault's other blobs and its password slot. Each vault
	// keeps its own, so the extension's sheets can open any vault opened here; the store's suggestions
	// carry their vault the same way.
	@objc func sync(_ call: CAPPluginCall) {
		let defaults = UserDefaults(suiteName: BrambleVault.appGroup)
		guard let vaultId = call.getString("vaultId"), let iv = call.getString("iv"), let ct = call.getString("ciphertext"),
			let group = Self.group
		else {
			call.reject("No vault to write AutoFill's copy for")
			return
		}
		// The key the extension seals a login to while the vault is locked (AutofillSeal), from the
		// vault's VEK in the native core.
		var sealKey: String?
		if #available(iOS 26.0, *), let vek = (try? exportVek(vault: vaultId)).flatMap({ Data(base64Encoded: $0) }),
			let key = try? AutofillSeal.publicKey(vek: vek)
		{
			sealKey = key.base64EncodedString()
		}
		// The password slot lets the extension unlock itself with the master password. Non-secret (the
		// wrappedVek stays AES-encrypted).
		let slot = call.getObject("slot").flatMap { try? JSONSerialization.data(withJSONObject: $0) }
			.flatMap { try? JSONDecoder().decode(SlotPayload.self, from: $0) }
		let nonEmpty = { (field: String) in call.getString(field).flatMap { $0.isEmpty ? nil : $0 } }
		let passkeyItems = (call.getArray("passkeyIdentities") ?? []).compactMap { $0 as? [String: Any] }
		let copy = VaultCopy(
			iv: iv, ciphertext: ct, vaultId: vaultId, vaultName: nonEmpty("vaultName"), vaultColor: nonEmpty("vaultColor"),
			slot: slot, passkeyIv: call.getString("passkeyIv"), passkeyCiphertext: call.getString("passkeyCiphertext"),
			passkeyCredentialIds: passkeyItems.compactMap { $0["credentialId"] as? String },
			writtenAt: (Date().timeIntervalSince1970 * 1000).rounded(), itemsIv: call.getString("itemsIv"),
			itemsCiphertext: call.getString("itemsCiphertext"), sealKey: sealKey)
		let listed = (call.getArray("listedVaultIds") as? [String]) ?? []
		let result = AppGroupHandoff.locked {
			Result { try AutofillCopies.write(copy, listed: listed, in: group, defaults: defaults) }
		}
		guard case .success(let written) = result else {
			call.reject("Couldn't write AutoFill's copy of the vault")
			return
		}
		// QuickType identities: populated only when the user opted into keyboard suggestions (the JS sends
		// identities then). Each carries a domain + username + its vault and record, never a password;
		// the extension maps the chosen record back to the decrypted login.
		let passwords: [ASPasswordCredentialIdentity] = (call.getArray("identities") ?? []).compactMap {
			guard let d = $0 as? [String: Any],
				let service = d["service"] as? String,
				let user = d["username"] as? String,
				let rid = d["recordId"] as? String
			else { return nil }
			return ASPasswordCredentialIdentity(
				serviceIdentifier: ASCredentialServiceIdentifier(identifier: service, type: .domain),
				user: user, recordIdentifier: AutofillCopies.tag(vaultId, rid))
		}
		let suggestLogins = call.getBool("suggestLogins") ?? !passwords.isEmpty
		if #available(iOS 17.0, *) {
			// Passkey identities (NOT gated on QuickType: the OS can't route a passkey sign-in to a
			// provider whose credentials it doesn't know). Metadata only; credentialID / userHandle arrive
			// as STANDARD base64, exactly what ASPasskeyCredentialIdentity wants as Data.
			let passkeys: [ASPasskeyCredentialIdentity] = passkeyItems.compactMap { d in
				guard let rp = d["rpId"] as? String,
					let cid = d["credentialId"] as? String, let credID = Data(base64Encoded: cid),
					let uh = d["userHandle"] as? String, let userHandle = Data(base64Encoded: uh)
				else { return nil }
				return ASPasskeyCredentialIdentity(
					relyingPartyIdentifier: rp, userName: (d["userName"] as? String) ?? "",
					credentialID: credID, userHandle: userHandle, recordIdentifier: AutofillCopies.tag(vaultId, cid))
			}
			// One-time-code identities (iOS 18+). Behind the SAME opt-in as the password ones: they carry a
			// domain + label in the clear, which also reveals WHICH sites have 2FA. The code itself is
			// generated in the extension from the VEK-encrypted seed, never stored here.
			var oneTimeCodes: [ASCredentialIdentity] = []
			if #available(iOS 18.0, *) {
				oneTimeCodes = (call.getArray("oneTimeCodeIdentities") ?? []).compactMap {
					guard let d = $0 as? [String: Any],
						let service = d["service"] as? String,
						let label = d["label"] as? String,
						let rid = d["recordId"] as? String
					else { return nil }
					return ASOneTimeCodeCredentialIdentity(
						serviceIdentifier: ASCredentialServiceIdentifier(identifier: service, type: .domain),
						label: label, recordIdentifier: AutofillCopies.tag(vaultId, rid))
				}
			}
			let all: [ASCredentialIdentity] = passwords + passkeys + oneTimeCodes
			Self.store {
				// The single copy's suggestions were untagged: only a full replace clears them.
				let read = Self.readStore()
				let othersGo = !suggestLogins || !written.pruned.isEmpty
				let plan: AutofillCopies.Plan =
					written.legacyRemoved ? .replaceAll : AutofillCopies.plan(.write, read.kind, othersGo: othersGo)
				Self.apply(plan, vaultId, read.items, all, suggestLogins: suggestLogins)
				for pruned in written.pruned {
					Self.apply(AutofillCopies.plan(.prune, read.kind), pruned, read.items, [], suggestLogins: true)
				}
			}
		} else {
			// Before iOS 17 the store takes passwords only, and holds the last vault's.
			Self.store {
				Self.wait { done in
					ASCredentialIdentityStore.shared.replaceCredentialIdentities(with: passwords) { _, _ in done(true) }
				}
			}
		}
		call.resolve()
	}

	// Drain the passkeys the AutoFill extension minted during sign-in registrations (it can't
	// write the vault itself). Returns the VEK-encrypted entries and clears them; the app
	// decrypts and merges them into the vault. See AppGroupHandoff.
	@objc func consumePendingPasskeys(_ call: CAPPluginCall) {
		call.resolve(["pending": AppGroupHandoff.take(.passkeys)])
	}

	// Drain the confirmed "fill and save" associations: VEK-encrypted records, cleared on read.
	@objc func consumePendingAssociations(_ call: CAPPluginCall) {
		call.resolve(["pending": AppGroupHandoff.take(.associations)])
	}

	// Put drained records back when the app could not decrypt them (they belong to whichever
	// vault was active at the pick), ahead of any a fill wrote after the drain.
	@objc func restorePendingAssociations(_ call: CAPPluginCall) {
		AppGroupHandoff.restore((call.getArray("keep") as? [[String: String]]) ?? [], to: .associations)
		call.resolve()
	}

	// Passkey handoff counterpart of the above.
	@objc func restorePendingPasskeys(_ call: CAPPluginCall) {
		AppGroupHandoff.restore((call.getArray("keep") as? [[String: String]]) ?? [], to: .passkeys)
		call.resolve()
	}

	// Logins the extension made or was asked to save. Read without clearing, and removed only once
	// the app has saved each one: the password is already on the site. Records sealed while the vault
	// was locked become VEK records of `vaultId` first, so the app reads one kind.
	@objc func peekPendingLogins(_ call: CAPPluginCall) {
		let vaultId = call.getString("vaultId")
		if #available(iOS 26.0, *), let vek = (try? exportVek(vault: vaultId)).flatMap({ Data(base64Encoded: $0) }) {
			AutofillSeal.unsealQueue(vek: vek) { text in
				(try? encryptWithVek(plaintext: text, vault: vaultId)).map { ["iv": $0.iv, "ciphertext": $0.ciphertext] }
			}
		}
		call.resolve(["pending": AppGroupHandoff.peek(.logins)])
	}

	@objc func removePendingLogins(_ call: CAPPluginCall) {
		AppGroupHandoff.remove(ivs: Set((call.getArray("ivs") as? [String]) ?? []), from: .logins)
		call.resolve()
	}

	/// A vault renamed or recoloured since its copy was written. Nothing when it has none.
	@objc func setVaultIdentity(_ call: CAPPluginCall) {
		if let vaultId = call.getString("vaultId"), let group = Self.group {
			let field = { (name: String) in call.getString(name).flatMap { $0.isEmpty ? nil : $0 } }
			AppGroupHandoff.locked {
				AutofillCopies.rename(vaultId, name: field("vaultName"), color: field("vaultColor"), in: group)
			}
		}
		call.resolve()
	}

	// The generator settings (not secret), so the passwords the extension makes follow them.
	@objc func setGenerator(_ call: CAPPluginCall) {
		if let settings = call.getObject("settings"), let data = try? JSONSerialization.data(withJSONObject: settings) {
			UserDefaults(suiteName: BrambleVault.appGroup)?.set(data, forKey: BrambleVault.generatorKey)
		}
		call.resolve()
	}

	// Erase every trace of a deleted vault: its copy, its suggestions and its keep-unlocked session
	// (each outlives the vault otherwise, readable with the credential it used). With no vault named,
	// every vault's and the extension's handoffs go too. One vault's delete leaves the handoff queues: the
	// records another vault's sheet made wait there for it, and the deleted vault's open under a key
	// that is gone with it.
	@objc func clear(_ call: CAPPluginCall) {
		let defaults = UserDefaults(suiteName: BrambleVault.appGroup)
		let vaultId = call.getString("vaultId")
		if let group = Self.group {
			AppGroupHandoff.locked {
				if let vaultId {
					AutofillCopies.remove(vaultId, in: group, defaults: defaults)
				} else {
					AutofillCopies.removeAll(in: group, defaults: defaults)
				}
			}
		}
		if vaultId == nil { AppGroupHandoff.removeAll() }
		Self.deleteSessions(vaultId)
		SecItemDelete(
			[
				kSecClass as String: kSecClassGenericPassword,
				kSecAttrService as String: BrambleVault.recentFillsService,
				kSecAttrAccessGroup as String: BrambleVault.accessGroup,
			] as CFDictionary)
		Self.store(
			{
				if #available(iOS 17.0, *), let vaultId {
					let read = Self.readStore()
					Self.apply(AutofillCopies.plan(.delete, read.kind), vaultId, read.items, [], suggestLogins: true)
				} else {
					Self.wait { done in ASCredentialIdentityStore.shared.removeAllCredentialIdentities { _, _ in done(true) } }
				}
			}, then: { call.resolve() })
	}

	// --- the OS's suggestions (ASCredentialIdentityStore) ---

	private static var group: URL? {
		FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: BrambleVault.appGroup)
	}

	/// One change to the store at a time, in order: two writes interleaving would each remove the
	/// suggestions the other had just saved, or keep both.
	private static let storeQueue = DispatchQueue(label: "app.bramble.mobile.autofill-store")

	/// Run `body` on the store's queue, unless Bramble isn't on in AutoFill: the store then ignores
	/// every change, so QuickType only fills once the provider is on. `then` runs either way.
	private static func store(_ body: @escaping () -> Void, then: (() -> Void)? = nil) {
		storeQueue.async {
			let enabled = wait { done in ASCredentialIdentityStore.shared.getState { done($0.isEnabled) } } ?? false
			if enabled { body() }
			then?()
		}
	}

	private final class Box<T> { var value: T? }

	/// Block the store's queue on one asynchronous answer, for up to five seconds.
	@discardableResult
	private static func wait<T>(_ start: (@escaping (T) -> Void) -> Void) -> T? {
		let done = DispatchSemaphore(value: 0)
		let box = Box<T>()
		start {
			box.value = $0
			done.signal()
		}
		return done.wait(timeout: .now() + 5) == .success ? box.value : nil
	}

	/// The store read back (iOS 17.4+), which alone says which suggestions are another vault's.
	@available(iOS 17.0, *)
	private static func readStore() -> (kind: AutofillCopies.Read, items: [ASCredentialIdentity]) {
		guard #available(iOS 17.4, *) else { return (.unsupported, []) }
		let store = ASCredentialIdentityStore.shared
		// NSArray because iOS before 27.2 returns private objects here, and a typed array traps on them.
		guard let read = wait({ done in Task { done(await store.credentialIdentities() as NSArray) } }) else {
			return (.slow, [])
		}
		guard let items = read as? [ASCredentialIdentity] else { return (.unsupported, []) }
		return (.got, items)
	}

	/// Carry out `plan` for `vaultId`: its suggestions go and `save` comes in their place. With
	/// suggestions off, every vault's logins and codes go, not only this one's.
	@available(iOS 17.0, *)
	private static func apply(
		_ plan: AutofillCopies.Plan, _ vaultId: String, _ existing: [ASCredentialIdentity], _ save: [ASCredentialIdentity],
		suggestLogins: Bool
	) {
		let store = ASCredentialIdentityStore.shared
		let stale = existing.filter {
			AutofillCopies.isTagged($0.recordIdentifier ?? "", for: vaultId)
				|| (!suggestLogins && !($0 is ASPasskeyCredentialIdentity))
		}
		let remove = { wait { done in Task { done((try? await store.removeCredentialIdentities(stale)) != nil) } } }
		let add = { wait { done in Task { done((try? await store.saveCredentialIdentities(save)) != nil) } } }
		switch plan {
		case .replaceAll: wait { done in Task { done((try? await store.replaceCredentialIdentities(save)) != nil) } }
		case .removeTaggedThenSave:
			if !stale.isEmpty { remove() }
			if !save.isEmpty { add() }
		case .saveOnly: if !save.isEmpty { add() }
		case .removeTagged: if !stale.isEmpty { remove() }
		case .clearAll: wait { done in store.removeAllCredentialIdentities { _, _ in done(true) } }
		case .nothing: break
		}
	}

	// How long the autofill extension may stay unlocked without re-auth (0 = off), for each vault.
	// Turning one off clears its live cached session immediately.
	@objc func setKeepUnlocked(_ call: CAPPluginCall) {
		let minutes = call.getInt("minutes") ?? 0
		let vaults = (call.getObject("vaults") ?? [:]).compactMapValues { ($0 as? NSNumber)?.intValue }
		let defaults = UserDefaults(suiteName: BrambleVault.appGroup)
		defaults?.set(minutes, forKey: BrambleVault.keepUnlockedKey)
		defaults?.set(vaults, forKey: BrambleVault.keepUnlockedVaultsKey)
		Self.endSessions(minutes: minutes, vaults: vaults)
		call.resolve()
	}

	/// The app's flag, for the extension's sheets.
	@objc func setSeveralVaults(_ call: CAPPluginCall) {
		UserDefaults(suiteName: BrambleVault.appGroup)?
			.set(call.getBool("on") ?? false, forKey: BrambleVault.severalVaultsKey)
		call.resolve()
	}

	// The app, or one vault in it, was locked by hand, so the extension must ask for auth again.
	@objc func lock(_ call: CAPPluginCall) {
		Self.deleteSessions(call.getString("vaultId"))
		call.resolve()
	}

	private static let sessionQuery: [String: Any] = [
		kSecClass as String: kSecClassGenericPassword,
		kSecAttrService as String: BrambleVault.sessionService,
		kSecAttrAccessGroup as String: BrambleVault.accessGroup,
	]

	// One vault's keep-unlocked session, or with none named every one's, by omitting the account from
	// the query: that also catches the un-suffixed item an older build wrote. Sessions are keyed
	// `vek:<vaultId>` so one vault's window cannot open another.
	private static func deleteSessions(_ vaultId: String? = nil) {
		deleteSession(account: vaultId.map { "\(BrambleVault.vekAccount):\($0)" })
	}

	private static func deleteSession(account: String?) {
		var query = sessionQuery
		if let account { query[kSecAttrAccount as String] = account }
		SecItemDelete(query as CFDictionary)
	}

	// The sessions a changed timeout leaves without a window. The extension ignores one, but would take it
	// again after the next change. Every one when they can't be listed.
	private static func endSessions(minutes: Int, vaults: [String: Int]) {
		var query = sessionQuery
		query[kSecReturnAttributes as String] = true
		query[kSecMatchLimit as String] = kSecMatchLimitAll
		var found: CFTypeRef?
		let status = SecItemCopyMatching(query as CFDictionary, &found)
		if status == errSecItemNotFound { return }
		guard status == errSecSuccess, let items = found as? [[String: Any]] else { return deleteSessions() }
		let accounts = items.map { $0[kSecAttrAccount as String] as? String ?? "" }
		for account in BrambleVault.endedSessions(accounts, minutes: minutes, vaults: vaults) {
			deleteSession(account: account)
		}
	}
}
