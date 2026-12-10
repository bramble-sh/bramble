// Which logins a page is offered first: run with `pnpm test:appex` in clients/desktop.
import AuthenticationServices
import Foundation

@main
struct AutofillMatchTests {
	static var failures = 0

	static func check(_ ok: Bool, _ what: String, line: Int = #line) {
		if !ok {
			failures += 1
			print("FAIL line \(line): \(what)")
		}
	}

	static func offered(_ saved: [String], on identifiers: [String]) -> [String] {
		let requested = identifiers.map(AutofillMatch.normalizeHost)
		return saved.sorted { AutofillMatch.hostRank([$0], requested) < AutofillMatch.hostRank([$1], requested) }
	}

	static func main() {
		let page = ["stats.example.com"]
		check(AutofillMatch.hostRank(["stats.example.com"], page) == 0, "the page's own host")
		check(AutofillMatch.hostRank(["example.com"], page) == 1, "its parent, one label up")
		check(AutofillMatch.hostRank(["example.com"], ["a.b.example.com"]) == 2, "a parent two labels up")
		check(AutofillMatch.hostRank(["a.stats.example.com"], page) > 1, "a host under the page, after its parents")
		check(AutofillMatch.hostRank(["d1.example.com", "stats.example.com"], page) == 0, "a login's closest host counts")

		// #183: Safari asks with the page's host and then its parent domains, most specific first.
		let saved = ["example.com", "d1.example.com", "a.stats.example.com", "stats.example.com"]
		let order = offered(saved, on: ["https://stats.example.com/login", "example.com"])
		check(
			order == ["stats.example.com", "example.com", "a.stats.example.com", "d1.example.com"],
			"the page's own subdomain first, not tied with the parent Safari also names: \(order)")
		check(
			offered(saved, on: ["example.com"]).first == "example.com",
			"on the parent domain itself, its own login first")

		// A request names hosts by domain or URL; an app's App ID is not one, whatever it spells.
		let named = AutofillMatch.hosts([
			ASCredentialServiceIdentifier(identifier: "https://www.GitHub.com/login", type: .URL),
			ASCredentialServiceIdentifier(identifier: "example.com", type: .domain),
		])
		check(named == ["github.com", "example.com"], "URL and domain identifiers name hosts: \(named)")
		if #available(macOS 26.2, *) {
			let app = AutofillMatch.hosts([
				ASCredentialServiceIdentifier(identifier: "A1B2C3D4E5.accounts.google.com", type: .app),
				ASCredentialServiceIdentifier(identifier: "google.com", type: .domain),
			])
			check(app == ["google.com"], "an app identifier names no host: \(app)")
		}

		if failures > 0 {
			print("\(failures) check(s) failed")
			exit(1)
		}
		print("autofill match: all checks passed")
	}
}
