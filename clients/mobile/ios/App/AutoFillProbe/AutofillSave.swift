// What the extension does with a password the system asks it to save (iOS 26.2): the decision, the
// pending-login records it queues, and the note of recent fills that spares a sheet after a login
// Bramble filled itself. Pure but for RecentFills' Keychain item, so `pnpm test:appex` in
// clients/desktop runs the rest. docs/ios-generate-save-insert.md.

import CryptoKit
import Foundation
import Security

/// A saved login as the decision reads it: the extension's Cred, or a test's own.
protocol SaveCandidate: HostCandidate {
	var recordId: String { get }
	var username: String { get }
	var password: String { get }
	/// The open vault it is in.
	var vaultId: String? { get }
}

extension SaveCandidate {
	var hostRules: [String?]? { nil }
	var vaultId: String? { nil }
}

enum SaveEvent {
	case userInitiated
	case formDidDisappear
	case generatedPasswordFilled
}

enum SaveDecision<C: SaveCandidate> {
	/// Already saved as it is.
	case done
	/// Queue it as a new login.
	case add
	/// Queue it as this login's new password, without asking.
	case update(C)
	/// Ask which of these to update, or to save it as a new login. Never empty.
	case ask([C])
}

enum AutofillSave {
	/// The table in docs/ios-generate-save-insert.md, against every open vault's logins for the
	/// requested hosts.
	static func decide<C: SaveCandidate>(
		username: String, password: String, hosts: [String], event: SaveEvent, logins: [C]
	) -> SaveDecision<C> {
		let fitting = AutofillMatch.closest(logins, hosts)
		let here = fitting.map(\.login)
		let user = username.trimmingCharacters(in: .whitespacesAndNewlines)
		// An app with no website (no host to match by): saved already if the login is anywhere.
		let known = hosts.isEmpty ? logins : here
		if known.contains(where: { $0.password == password && (user.isEmpty || sameUser($0.username, user)) }) {
			return .done
		}
		// Filled into a form not sent yet: keep it, decide nothing.
		if event == .generatedPasswordFilled { return .add }
		if !user.isEmpty {
			let same = fitting.filter { sameUser($0.login.username, user) }
			guard let mine = same.first else { return .add }
			// In more than one vault: which to change is the person's choice.
			if Set(same.map(\.login.vaultId)).count > 1 { return .ask(same.map(\.login)) }
			return event == .userInitiated && !mine.sibling ? .update(mine.login) : .ask([mine.login])
		}
		return here.isEmpty ? .add : .ask(here)
	}

	/// Which vault a new login goes to: the one that took an earlier telling of it, else the first of
	/// the `open` ones, the one used last first, with a login for the site, else `last`, the vault
	/// unlocked last, open or not.
	static func vaultForNew<C: SaveCandidate>(
		hosts: [String], logins: [C], told: [String?] = [], open: [String?], last: String?
	) -> String? {
		if let earlier = told.last { return earlier }
		let holding = Set(AutofillMatch.closest(logins, hosts).map(\.login.vaultId))
		return open.first { holding.contains($0) } ?? last
	}

	static func sameUser(_ a: String, _ b: String) -> Bool {
		a.trimmingCharacters(in: .whitespacesAndNewlines)
			.caseInsensitiveCompare(b.trimmingCharacters(in: .whitespacesAndNewlines)) == .orderedSame
	}

	/// The saved logins with the queue laid over them, in queue order, as the app will apply it: an
	/// update puts its password on its login (or comes back as a new one if that login is gone), and
	/// a new login is added unless the app has saved it since. `make` builds a login from a pending
	/// record, over the saved one it updates when there is one.
	static func withPending<C: SaveCandidate>(
		_ saved: [C], _ pending: [(iv: String, login: PendingLogin)],
		make: (_ updating: C?, _ iv: String, _ login: PendingLogin) -> C
	) -> [C] {
		var out = saved
		for (iv, login) in pending {
			if let id = login.entryId, let i = out.firstIndex(where: { $0.recordId == id }) {
				out[i] = make(out[i], iv, login)
			} else if !out.contains(where: {
				$0.password == login.password && $0.username == login.username && savedFor($0, login)
			}) {
				out.append(make(nil, iv, login))
			}
		}
		return out
	}

	/// Whether `saved` holds `login`'s site, or any site for a login with none, as the app counts a
	/// pending login already saved (pending-login.ts, savedFor).
	private static func savedFor<C: SaveCandidate>(_ saved: C, _ login: PendingLogin) -> Bool {
		let host = hostOf(address: login.url)
		return host.isEmpty || saved.services.contains { hostOf(address: $0) == host }
	}
}

/// One record of the pending-login queue, decrypted. The app reads the same JSON
/// (clients/mobile/src/autofill-pending-logins.ts).
struct PendingLogin: Equatable {
	var name: String
	var url: String
	var username: String
	var password: String
	/// The login whose password this replaces; nil for a new login.
	var entryId: String?

	init(name: String, url: String, username: String, password: String, entryId: String? = nil) {
		self.name = name
		self.url = url
		self.username = username
		self.password = password
		self.entryId = entryId
	}

	/// The same login told again with as much or more, such as a password filled into a form and
	/// then the form sent with its username: same site and password, `earlier`'s username empty or
	/// the same, and nothing of `earlier`'s lost: the login it updates, or its name (one typed in New
	/// login) unless this updates a login. The record decides, since iOS reuses its form ids across
	/// pages.
	func replaces(_ earlier: PendingLogin) -> Bool {
		url == earlier.url && password == earlier.password
			&& (earlier.username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
				|| AutofillSave.sameUser(earlier.username, username))
			&& (earlier.entryId == nil || earlier.entryId == entryId)
			&& (name == earlier.name || entryId != nil)
	}

	/// Nil without a password: nothing could ever save it.
	init?(json: String) {
		guard let d = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [String: Any],
			let password = d["password"] as? String, !password.isEmpty
		else { return nil }
		let text = { (key: String) in (d[key] as? String) ?? "" }
		self.init(
			name: text("name"), url: text("url"), username: text("username"), password: password,
			entryId: (d["entryId"] as? String).flatMap { $0.isEmpty ? nil : $0 })
	}

	var json: String? {
		var d: [String: String] = ["name": name, "url": url, "username": username, "password": password]
		if let entryId { d["entryId"] = entryId }
		return (try? JSONSerialization.data(withJSONObject: d, options: .sortedKeys)).flatMap { String(data: $0, encoding: .utf8) }
	}
}

/// The logins the extension filled in the last few minutes, as MACs of username and password under a
/// random key kept beside them in one Keychain item, so a save of what it just filled needs no sheet.
enum RecentFills {
	static let window: TimeInterval = 5 * 60

	struct Note: Codable, Equatable {
		var key: Data
		var fills: [Fill]
	}

	struct Fill: Codable, Equatable {
		let mac: Data
		let at: TimeInterval
	}

	static func mac(key: Data, username: String, password: String) -> Data {
		let user = username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
		return Data(HMAC<SHA256>.authenticationCode(for: Data("\(user)\u{0}\(password)".utf8), using: SymmetricKey(data: key)))
	}

	/// `note` with this fill added, and those past the window gone.
	static func adding(_ note: Note, username: String, password: String, now: TimeInterval) -> Note {
		var out = note
		out.fills = out.fills.filter { now - $0.at < window } + [Fill(mac: mac(key: note.key, username: username, password: password), at: now)]
		return out
	}

	static func contains(_ note: Note, username: String, password: String, now: TimeInterval) -> Bool {
		let m = mac(key: note.key, username: username, password: password)
		return note.fills.contains { $0.mac == m && now - $0.at < window }
	}

	static func record(username: String, password: String) {
		let note = load() ?? Note(key: SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }, fills: [])
		save(adding(note, username: username, password: password, now: Date().timeIntervalSince1970))
	}

	static func wasJustFilled(username: String, password: String) -> Bool {
		guard let note = load() else { return false }
		return contains(note, username: username, password: password, now: Date().timeIntervalSince1970)
	}

	private static var query: [String: Any] {
		[
			kSecClass as String: kSecClassGenericPassword,
			kSecAttrService as String: BrambleVault.recentFillsService,
			kSecAttrAccount as String: "fills",
			kSecAttrAccessGroup as String: BrambleVault.accessGroup,
		]
	}

	private static func load() -> Note? {
		var q = query
		q[kSecReturnData as String] = true
		q[kSecMatchLimit as String] = kSecMatchLimitOne
		var item: CFTypeRef?
		guard SecItemCopyMatching(q as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
		return try? JSONDecoder().decode(Note.self, from: data)
	}

	private static func save(_ note: Note) {
		guard let data = try? JSONEncoder().encode(note) else { return }
		SecItemDelete(query as CFDictionary)
		var add = query
		add[kSecValueData as String] = data
		add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
		SecItemAdd(add as CFDictionary, nil)
	}
}
