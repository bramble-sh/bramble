// Lists that draw on every open vault: each vault's rows under its name, and a row to unlock each one
// that is closed (docs/multiple-vaults.md, "Autofill from every open vault"). Pure, so
// `pnpm test:appex` in clients/desktop checks it. Shared by the iOS and macOS extensions.

/// A vault the sheet could open too.
struct ClosedVault {
	let id: String
	let name: String
	let color: String?
}

enum VaultRow<Item> {
	/// A vault's name over its rows, by its place among the vaults listed.
	case name(Int)
	/// `vault` when the row is in a vault's group, `last` when it ends it.
	case item(Item, vault: Int?, last: Bool)
}

/// Each vault's items as rows: a group for each that has any, or plain rows when only one is listed.
func grouped<Item>(_ vaults: [[Item]]) -> [VaultRow<Item>] {
	guard vaults.count > 1 else { return vaults.joined().map { .item($0, vault: nil, last: false) } }
	return vaults.enumerated().flatMap { vault, own -> [VaultRow<Item>] in
		if own.isEmpty { return [] }
		return [.name(vault)] + own.enumerated().map { .item($1, vault: vault, last: $0 == own.count - 1) }
	}
}

/// Whether `text` (lowercased) holds every word of a search, in any order, as the app's own search asks.
func found(_ words: [Substring], in text: String) -> Bool { words.allSatisfy { text.contains($0) } }

func searchWords(_ query: String) -> [Substring] {
	query.lowercased().split(whereSeparator: { $0.isWhitespace })
}
