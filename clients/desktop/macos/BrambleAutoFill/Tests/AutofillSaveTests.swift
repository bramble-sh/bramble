// What the iOS extension does with a password the system asks it to save: run with
// `pnpm test:appex` in clients/desktop.
import Foundation

@main
struct AutofillSaveTests {
	static var failures = 0

	static func check(_ ok: Bool, _ what: String, line: Int = #line) {
		if !ok {
			failures += 1
			print("FAIL line \(line): \(what)")
		}
	}

	struct Login: SaveCandidate, Equatable {
		let recordId: String
		let username: String
		let password: String
		let services: [String]
		var subdomainMatch: String? = nil
		var vaultId: String? = nil
	}

	static func describe(_ d: SaveDecision<Login>) -> String {
		switch d {
		case .done: return "done"
		case .add: return "add"
		case .update(let l): return "update \(l.recordId)"
		case .ask(let ls): return "ask \(ls.map(\.recordId).joined(separator: ","))"
		}
	}

	static let vault = [
		Login(recordId: "gh", username: "ada@example.com", password: "old", services: ["github.com"]),
		Login(recordId: "gh2", username: "work", password: "other", services: ["https://github.com/login"]),
		Login(recordId: "sub", username: "ada@example.com", password: "deep", services: ["gist.github.com"]),
		Login(recordId: "x", username: "ada@example.com", password: "old", services: ["example.org"]),
	]

	static func decide(_ user: String, _ pass: String, _ hosts: [String], _ event: SaveEvent) -> String {
		describe(AutofillSave.decide(username: user, password: pass, hosts: hosts, event: event, logins: vault))
	}

	static func main() {
		// Already saved: nothing to do, whatever the event.
		for event in [SaveEvent.userInitiated, .formDidDisappear, .generatedPasswordFilled] {
			check(decide("ada@example.com", "old", ["github.com"], event) == "done", "same login: \(event)")
		}
		check(decide(" ADA@example.com ", "old", ["github.com"], .formDidDisappear) == "done", "usernames compare loosely")
		check(decide("", "other", ["github.com"], .formDidDisappear) == "done", "no username, a saved password here")

		// New username here: a new login.
		check(decide("new@example.com", "pw", ["github.com"], .formDidDisappear) == "add", "new username")
		check(decide("ada@example.com", "pw", ["unknown.net"], .formDidDisappear) == "add", "new site")
		check(decide("ada@example.com", "pw", [], .userInitiated) == "add", "no site at all (an app)")
		check(decide("ada@example.com", "old", [], .formDidDisappear) == "done", "an app's login saved anywhere")

		// The same login in two open vaults: which to change is asked, even when the person asked to save.
		let twice = [
			Login(recordId: "a", username: "sam", password: "old", services: ["github.com"], vaultId: "home"),
			Login(recordId: "a", username: "sam", password: "old", services: ["github.com"], vaultId: "work"),
		]
		let asked = { (logins: [Login]) in
			describe(AutofillSave.decide(username: "sam", password: "new", hosts: ["github.com"], event: .userInitiated, logins: logins))
		}
		check(asked(twice) == "ask a,a", "in two vaults: \(asked(twice))")
		check(asked([twice[0]]) == "update a", "in one")

		// A new login's vault: where it was told before, else one with a login for the site, else the last.
		let goes = { (hosts: [String], told: [String?], open: [String?], last: String?) in
			AutofillSave.vaultForNew(hosts: hosts, logins: twice.filter { open.contains($0.vaultId) }, told: told, open: open, last: last)
		}
		check(goes(["github.com"], [], ["other", "work", "home"], "other") == "work", "the vault used last that knows the site")
		check(goes(["unknown.net"], [], ["home", "work"], "home") == "home", "none knows it: the last one unlocked")
		check(goes(["unknown.net"], [], ["home"], "shut") == "shut", "even when that is closed")
		check(goes(["github.com"], ["other"], ["home", "other"], "home") == "other", "an earlier telling decides")

		// Same username, other password: the person asked, so update; a form going away asks first.
		check(decide("ada@example.com", "new", ["github.com"], .userInitiated) == "update gh", "asked to save: update")
		check(decide("ada@example.com", "new", ["github.com"], .formDidDisappear) == "ask gh", "form gone: ask")
		check(decide("ada@example.com", "new", ["gist.github.com", "github.com"], .formDidDisappear) == "ask sub",
			"the page's own host first")

		// A generated password filled into a form not sent yet: never an update.
		check(decide("ada@example.com", "gen", ["github.com"], .generatedPasswordFilled) == "add", "generated: add")

		// No username: which of this site's logins?
		check(decide("", "new", ["github.com"], .userInitiated) == "ask gh,gh2,sub", "no username: ask among this site's")
		check(decide("", "new", ["example.org"], .formDidDisappear) == "ask x", "no username, one login: ask about it")
		check(decide("", "new", ["unknown.net"], .formDidDisappear) == "add", "no username, nothing here: add")

		// The same username on another host of the site may have another password: ask, whatever the event.
		check(decide("ada@example.com", "new", ["www2.github.com"], .userInitiated) == "update gh", "the site's own login")
		let sibling = [Login(recordId: "s", username: "u", password: "p", services: ["accounts.example.com"])]
		check(describe(AutofillSave.decide(username: "u", password: "q", hosts: ["shop.example.com"], event: .userInitiated, logins: sibling)) == "ask s",
			"another host's login is never changed unasked")

		// Exact-match logins don't answer for a subdomain.
		let exact = [Login(recordId: "e", username: "u", password: "p", services: ["example.com"], subdomainMatch: "exact")]
		check(describe(AutofillSave.decide(username: "u", password: "q", hosts: ["login.example.com"], event: .userInitiated, logins: exact)) == "add",
			"exact match holds")

		pending()
		replaces()
		overlay()
		recentFills()
		if failures > 0 {
			print("\(failures) failure(s)")
			exit(1)
		}
		print("autofill save: all checks passed")
	}

	static func pending() {
		let update = PendingLogin(name: "GitHub", url: "https://github.com", username: "ada", password: "pw", entryId: "gh")
		check(update.json.flatMap(PendingLogin.init(json:)) == update, "round trip")
		let plain = PendingLogin(name: "", url: "", username: "", password: "pw")
		check(plain.json?.contains("entryId") == false, "no empty extras")
		check(PendingLogin(json: #"{"name":"a","password":""}"#) == nil, "no password, no record")
		check(PendingLogin(json: #"{"password":"p","entryId":""}"#)?.entryId == nil, "empty ids read as none")
		check(PendingLogin(json: "not json") == nil, "garbage")
		// What the picker's New login wrote before these fields existed.
		check(PendingLogin(json: #"{"name":"n","url":"u","username":"x","password":"p"}"#)
			== PendingLogin(name: "n", url: "u", username: "x", password: "p"), "older records read")
	}

	static func replaces() {
		let site = "https://example.com"
		let filled = PendingLogin(name: "example.com", url: site, username: "", password: "gen")
		let sent = PendingLogin(name: "example.com", url: site, username: "ada", password: "gen")
		check(sent.replaces(filled), "the form sent after its password was filled")
		check(sent.replaces(sent), "the same login again")
		check(PendingLogin(name: "example.com", url: site, username: " ADA ", password: "gen").replaces(sent), "usernames compare loosely")
		let update = PendingLogin(name: "Example", url: site, username: "ada", password: "gen", entryId: "e1")
		check(update.replaces(sent), "a filled password becomes an update, under the login's name")
		check(update.replaces(update), "the same update again")
		check(!sent.replaces(update), "never a new login over an update")
		check(!PendingLogin(name: "Example", url: site, username: "ada", password: "gen", entryId: "e2").replaces(update),
			"never an update of another login")
		let typed = PendingLogin(name: "Work mail", url: site, username: "ada", password: "gen")
		check(!sent.replaces(typed), "keeps a name typed in New login")
		check(!filled.replaces(sent), "never by one that says less")
		check(!PendingLogin(name: "", url: site, username: "bo", password: "gen").replaces(sent), "another account")
		check(!PendingLogin(name: "", url: site, username: "ada", password: "other").replaces(sent), "another password")
		check(!PendingLogin(name: "", url: "https://other.net", username: "", password: "gen").replaces(filled), "another site")
	}

	static func overlay() {
		let saved = [
			Login(recordId: "gh", username: "ada", password: "old", services: ["github.com"]),
			Login(recordId: "x", username: "bo", password: "same", services: ["example.org"]),
		]
		let queue: [(iv: String, login: PendingLogin)] = [
			("i1", PendingLogin(name: "GitHub", url: "", username: "ada", password: "new", entryId: "gh")),
			("i2", PendingLogin(name: "Example", url: "https://example.org", username: "bo", password: "same")),
			("i3", PendingLogin(name: "Gone", url: "https://gone.net", username: "cy", password: "pw", entryId: "deleted")),
			("i4", PendingLogin(name: "New", url: "https://new.net", username: "di", password: "fresh")),
			("i5", PendingLogin(name: "GitHub", url: "", username: "ada", password: "newer", entryId: "gh")),
			("i6", PendingLogin(name: "Other", url: "https://other.org", username: "bo", password: "same")),
		]
		let out = AutofillSave.withPending(saved, queue) { base, iv, p in
			Login(recordId: base?.recordId ?? "pending:\(iv)", username: base?.username ?? p.username, password: p.password,
				services: base?.services ?? [p.url])
		}
		check(out.map(\.recordId) == ["gh", "x", "pending:i3", "pending:i4", "pending:i6"],
			"updates in place, saved ones skipped, the rest added, another site's too")
		check(out[0].password == "newer" && out[0].services == ["github.com"], "the last update wins, over the saved login")
		check(out[2].username == "cy", "an update whose login is gone comes back as a new one")
	}

	static func recentFills() {
		let key = Data(repeating: 7, count: 32)
		var note = RecentFills.Note(key: key, fills: [])
		note = RecentFills.adding(note, username: "Ada", password: "pw", now: 1000)
		check(RecentFills.contains(note, username: " ada ", password: "pw", now: 1100), "a fill a moment ago")
		check(!RecentFills.contains(note, username: "ada", password: "PW", now: 1100), "passwords compare exactly")
		check(!RecentFills.contains(note, username: "ada", password: "pw", now: 1000 + RecentFills.window), "too long ago")
		note = RecentFills.adding(note, username: "b", password: "q", now: 1000 + RecentFills.window + 1)
		check(note.fills.count == 1, "old fills dropped as new ones come")
		check(note.fills.allSatisfy { !$0.mac.isEmpty && String(data: $0.mac, encoding: .utf8)?.contains("q") != true },
			"only MACs kept")
		let other = RecentFills.Note(key: Data(repeating: 8, count: 32), fills: note.fills)
		check(!RecentFills.contains(other, username: "b", password: "q", now: 1000 + RecentFills.window + 2), "keyed")
	}
}
