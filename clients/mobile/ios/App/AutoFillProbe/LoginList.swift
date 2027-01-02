// What the AutoFill sheet's login list shows: the page's logins, the rest on request, or a search.
// With more than one vault open the logins are under their vault's name, a group each (VaultGroups).
// Pure, so `pnpm test:appex` in clients/desktop checks it. Shared by the iOS and macOS extensions.

/// An open vault's logins: the page's, closest first, and all of them, in the order listed.
struct VaultLogins {
	let name: String
	let color: String?
	let matches: [Cred]
	let all: [Cred]
	/// The site's passkeys, above its logins, when a page's passkey request opened the sheet.
	var passkeys: [Passkey] = []
}

/// The list as flat rows, so it builds only what is on screen however large the vaults are.
enum LoginRow: Identifiable {
	enum Label: Hashable {
		case page
		case noMatches
		case rest
		case results(Int)
		case noResults
	}
	enum Entry {
		case passkey(Passkey)
		case login(Cred)
	}

	case label(Label)
	/// A vault's name over its rows, by its place in `LoginList.vaults`.
	case vault(Int, under: Label)
	/// `vault` when the row is in a vault's group, `last` when it ends it.
	case entry(Entry, vault: Int?, last: Bool)
	case usePasskey
	case unlock(ClosedVault)
	case showAll(Int)

	var id: String {
		switch self {
		case .label(let label): return "label:\(label)"
		case .vault(let vault, let label): return "vault:\(vault):\(label)"
		case .entry(.passkey(let pk), _, _): return "passkey:\(pk.credentialId)"
		case .entry(.login(let cred), _, _): return "login:\(cred.id)"
		case .usePasskey: return "usePasskey"
		case .unlock(let vault): return "unlock:\(vault.id)"
		case .showAll: return "showAll"
		}
	}
}

struct LoginList {
	let vaults: [VaultLogins]
	/// Vaults a row unlocks, near the top: what the page needs may be in one of them.
	let closed: [ClosedVault]
	/// A way to the passkeys, under logins the app supplied: they need an unlock here to be seen.
	let offersPasskey: Bool
	// Search text per login, lowercased once rather than on every keystroke.
	private let haystacks: [[String]]

	init(vaults: [VaultLogins], closed: [ClosedVault] = [], offersPasskey: Bool = false) {
		self.vaults = vaults
		self.closed = closed
		self.offersPasskey = offersPasskey
		haystacks = vaults.map { vault in
			vault.all.map { "\($0.name) \($0.username) \($0.services.joined(separator: " "))".lowercased() }
		}
	}

	var count: Int { vaults.reduce(0) { $0 + $1.all.count } }

	func rows(query: String = "", showAll: Bool = false) -> [LoginRow] {
		let unlocks = closed.map(LoginRow.unlock)
		let words = searchWords(query)
		if !words.isEmpty {
			let results = zip(vaults, haystacks).map { vault, hays in
				zip(vault.all, hays).filter { found(words, in: $1) }.map { LoginRow.Entry.login($0.0) }
			}
			let count = results.reduce(0) { $0 + $1.count }
			return (count == 0 ? [.label(.noResults)] : [.label(.results(count))] + rows(results, under: .results(count)))
				+ unlocks
		}
		if vaults.allSatisfy({ $0.matches.isEmpty && $0.passkeys.isEmpty }) {
			if count == 0 { return unlocks }
			return [.label(.noMatches)] + unlocks + rows(logins(vaults.map(\.all)), under: .noMatches)
		}
		let page =
			[.label(.page)]
			+ rows(zip(vaults, logins(vaults.map(\.matches))).map { $0.passkeys.map { .passkey($0) } + $1 }, under: .page)
			+ (offersPasskey ? [.usePasskey] : []) + unlocks
		let rest = vaults.map { vault in
			let matched = Set(vault.matches.map(\.id))
			return vault.all.filter { !matched.contains($0.id) }
		}
		let more = rest.reduce(0) { $0 + $1.count }
		if more == 0 { return page }
		return page + (showAll ? [.label(.rest)] + rows(logins(rest), under: .rest) : [.showAll(more)])
	}

	private func logins(_ vaults: [[Cred]]) -> [[LoginRow.Entry]] { vaults.map { $0.map { .login($0) } } }

	private func rows(_ entries: [[LoginRow.Entry]], under label: LoginRow.Label) -> [LoginRow] {
		grouped(entries).map { row in
			switch row {
			case .name(let vault): return .vault(vault, under: label)
			case .item(let entry, let vault, let last): return .entry(entry, vault: vault, last: last)
			}
		}
	}
}
