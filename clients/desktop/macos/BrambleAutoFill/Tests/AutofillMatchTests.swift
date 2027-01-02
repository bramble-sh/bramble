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

	struct Login: HostCandidate {
		let services: [String]
		var hostRules: [String?]? = nil
		var subdomainMatch: String? = nil
	}

	static func offered(_ saved: [String], on requested: [String]) -> [String] {
		AutofillMatch.closest(saved.map { Login(services: [$0]) }, requested).map { $0.login.services[0] }
	}

	static func matches(
		_ services: [String], hostRules: [String?]?, subdomainMatch: String?, requested: [String]
	) -> Bool {
		let login = Login(services: services, hostRules: hostRules, subdomainMatch: subdomainMatch)
		return !AutofillMatch.closest([login], requested).isEmpty
	}

	static func main() {
		let page = ["stats.example.com"]
		// #183: Safari asks with the page's host and then its parent domains, most specific first.
		let saved = ["example.com", "d1.example.com", "a.stats.example.com", "stats.example.com"]
		let order = offered(saved, on: ["https://stats.example.com/login", "example.com"])
		check(
			order == ["stats.example.com", "example.com", "a.stats.example.com", "d1.example.com"],
			"the page's own subdomain first, not tied with the parent Safari also names: \(order)")
		check(
			offered(saved, on: ["example.com"]).first == "example.com",
			"on the parent domain itself, its own login first")
		check(offered(["example.com", "example.org"], on: []) == [], "a request that names no host")
		check(offered(["alice.github.io"], on: ["bob.github.io", "github.io"]) == [], "a shared host's tenants")
		check(
			AutofillMatch.closest([Login(services: ["d1.example.com"]), Login(services: ["example.com"])], page)
				.map(\.sibling) == [false, true],
			"another host of the site is told apart")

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

		check(
			matches(
				["app.example.com", "example.com"],
				hostRules: ["host", "never"],
				subdomainMatch: nil,
				requested: ["app.example.com", "example.com"]),
			"never on a parent domain does not veto the page host")
		check(
			!matches(
				["example.com", "admin.example.com"],
				hostRules: ["subdomain", "never"],
				subdomainMatch: nil,
				requested: ["admin.example.com", "example.com"]),
			"never on the page host vetoes a subdomain match")
		check(
			!matches(
				["example.com"],
				hostRules: ["host"],
				subdomainMatch: nil,
				requested: ["app.example.com", "example.com"]),
			"host rule checks only the page host, not parent domains")
		check(
			matches(
				["example.com"],
				hostRules: ["host"],
				subdomainMatch: nil,
				requested: ["example.com"]),
			"host rule matches the exact page host")
		check(
			!matches(
				["example.com"],
				hostRules: nil,
				subdomainMatch: "exact",
				requested: ["app.example.com", "example.com"]),
			"legacy exact mode checks only the page host, not parent domains")
		check(
			matches(
				["example.com"],
				hostRules: nil,
				subdomainMatch: "exact",
				requested: ["example.com"]),
			"legacy exact mode matches the exact page host")
		check(
			matches(
				["example.com"],
				hostRules: ["subdomain"],
				subdomainMatch: "exact",
				requested: ["app.example.com", "example.com"]),
			"subdomain rule overrides legacy exact mode")
		check(
			!matches(
				["example.com"],
				hostRules: ["extensionOnly"],
				subdomainMatch: nil,
				requested: ["example.com"]),
			"extensionOnly rule is skipped")
		check(
			matches(
				["sub.example.com"],
				hostRules: ["baseDomain"],
				subdomainMatch: nil,
				requested: ["app.example.com", "example.com"]),
			"baseDomain rule still matches via parent domain")

		if failures > 0 {
			print("\(failures) check(s) failed")
			exit(1)
		}
		print("autofill match: all checks passed")
	}
}
