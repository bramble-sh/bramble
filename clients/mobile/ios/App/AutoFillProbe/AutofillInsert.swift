// What Insert (iOS 18) offers: the vault's logins, cards and identities, each with the values it can
// put in a text field. Pure, so `pnpm test:appex` in clients/desktop runs it. Shared with macOS for
// ItemField, which a login carries. docs/ios-generate-save-insert.md.

import Foundation

/// One value Insert can put in a text field. `key` names what it is ("username", "number",
/// "custom", ...), and `label` is a custom field's own name.
struct ItemField: Decodable, Equatable {
	let key: String
	let value: String
	var label: String? = nil
}

/// A card or an identity, from the VEK-encrypted items blob.
struct VaultItem: Decodable {
	let recordId: String
	let kind: String
	let name: String
	let fields: [ItemField]
}

struct InsertItem: Identifiable, Equatable {
	enum Kind { case login, card, identity }

	let id: String
	let kind: Kind
	let name: String
	/// The line under the name: a login's username, a card's last digits, an identity's email.
	let detail: String
	let fields: [ItemField]
	/// The open vault it is in.
	var vaultId: String? = nil

	static func login(
		id: String, name: String, username: String, password: String, totp: String?, custom: [ItemField]?
	) -> InsertItem {
		var fields: [ItemField] = []
		if !username.isEmpty { fields.append(ItemField(key: "username", value: username)) }
		if !password.isEmpty { fields.append(ItemField(key: "password", value: password)) }
		if let totp, Totp.generate(totp) != nil { fields.append(ItemField(key: "totp", value: totp)) }
		fields += (custom ?? []).filter { !$0.value.isEmpty }
		return InsertItem(id: id, kind: .login, name: name, detail: username, fields: fields)
	}

	/// Nil for a kind Insert doesn't know, or an item with nothing in it.
	static func item(_ item: VaultItem) -> InsertItem? {
		let kind: Kind
		switch item.kind {
		case "card": kind = .card
		case "identity": kind = .identity
		default: return nil
		}
		let fields = item.fields.filter { !$0.value.isEmpty }
		guard !fields.isEmpty else { return nil }
		let value = { (key: String) in fields.first { $0.key == key }?.value }
		let detail = kind == .card ? value("number").map(InsertText.lastFour) : value("email") ?? value("name")
		return InsertItem(id: item.recordId, kind: kind, name: item.name, detail: detail ?? "", fields: fields)
	}
}

/// An open vault's items, in the order listed.
struct VaultItems {
	let name: String
	let color: String?
	let items: [InsertItem]
}

/// The list's rows: each kind under its own heading, and with several vaults open, each vault's
/// under its name.
enum InsertRow: Identifiable {
	case nothing
	case kind(InsertItem.Kind)
	/// A vault's name over its items of a kind, by its place in `InsertList.vaults`.
	case vault(Int, under: InsertItem.Kind)
	/// `vault` when the row is in a vault's group, `last` when it ends it.
	case item(InsertItem, vault: Int?, last: Bool)
	case unlock(ClosedVault)

	var id: String {
		switch self {
		case .nothing: return "nothing"
		case .kind(let kind): return "kind:\(kind)"
		case .vault(let vault, let kind): return "vault:\(vault):\(kind)"
		case .item(let item, _, _): return "item:\(item.vaultId ?? ""):\(item.id)"
		case .unlock(let vault): return "unlock:\(vault.id)"
		}
	}
}

struct InsertList {
	let vaults: [VaultItems]
	/// Vaults a row unlocks: at the top, or under what a search finds.
	let closed: [ClosedVault]
	// Search text per item, lowercased once rather than on every keystroke.
	private let haystacks: [[String]]

	init(vaults: [VaultItems], closed: [ClosedVault] = []) {
		self.vaults = vaults
		self.closed = closed
		haystacks = vaults.map { vault in vault.items.map { "\($0.name) \($0.detail)".lowercased() } }
	}

	var isEmpty: Bool { vaults.allSatisfy(\.items.isEmpty) }

	func rows(query: String = "") -> [InsertRow] {
		let words = searchWords(query)
		let shown = zip(vaults, haystacks).map { vault, hays in
			zip(vault.items, hays).filter { found(words, in: $1) }.map(\.0)
		}
		let unlocks = closed.map(InsertRow.unlock)
		let items = [InsertItem.Kind.login, .card, .identity].flatMap { kind -> [InsertRow] in
			let rows = grouped(shown.map { $0.filter { $0.kind == kind } }).map { row -> InsertRow in
				switch row {
				case .name(let vault): return .vault(vault, under: kind)
				case .item(let item, let vault, let last): return .item(item, vault: vault, last: last)
				}
			}
			return rows.isEmpty ? [] : [.kind(kind)] + rows
		}
		let list = items.isEmpty ? [.nothing] : items
		return words.isEmpty ? unlocks + list : list + unlocks
	}
}

enum InsertText {
	static let mask = "••••••••"

	static func lastFour(_ number: String) -> String { "•••• \(String(number.filter(\.isNumber).suffix(4)))" }

	/// What the list shows: secrets masked, a card number by its last four, a code as it is now.
	static func shown(_ field: ItemField, now: Date, locale: Locale = .current) -> String {
		switch field.key {
		case "password", "cvv", "custom": return mask
		case "number": return lastFour(field.value)
		default: return text(field, now: now, locale: locale) ?? ""
		}
	}

	/// What a tap inserts: a one-time code made now, a country by its name, a birthday as the
	/// locale writes a date. Nil when a code can't be made.
	static func text(_ field: ItemField, now: Date, locale: Locale = .current) -> String? {
		switch field.key {
		case "totp":
			return Totp.generate(field.value, now: now)
		case "country" where field.value.count == 2:
			return locale.localizedString(forRegionCode: field.value.uppercased()) ?? field.value
		case "birthday":
			return birthday(field.value, locale: locale) ?? field.value
		default:
			return field.value
		}
	}

	private static func birthday(_ iso: String, locale: Locale) -> String? {
		let utc = TimeZone(identifier: "UTC")
		let parse = DateFormatter()
		parse.locale = Locale(identifier: "en_US_POSIX")
		parse.timeZone = utc
		parse.dateFormat = "yyyy-MM-dd"
		guard let date = parse.date(from: iso) else { return nil }
		let format = DateFormatter()
		format.locale = locale
		format.timeZone = utc
		format.setLocalizedDateFormatFromTemplate("yyyyMMdd")
		return format.string(from: date)
	}
}
