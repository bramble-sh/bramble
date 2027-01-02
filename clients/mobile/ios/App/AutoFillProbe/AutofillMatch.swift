// Which saved logins fit the page asking, and in what order. The Rust core decides (core-rust's
// host_match.rs), as it does for Android and the desktop. Shared by the iOS and macOS extensions.

import AuthenticationServices
import Foundation

/// A saved login as the matcher reads it.
protocol HostCandidate {
	var services: [String] { get }
	var subdomainMatch: String? { get }
	var hostRules: [String?]? { get }
}

enum AutofillMatch {
	/// The hosts a request names. Only a domain or URL names one: an app identifier (iOS and
	/// macOS 26.2) is an App ID the app chose, so read as a host it could name itself after any site.
	static func hosts(_ ids: [ASCredentialServiceIdentifier]) -> [String] {
		ids.filter { $0.type == .domain || $0.type == .URL }
			.map { hostOf(address: $0.identifier) }
			.filter { !$0.isEmpty }
	}

	/// The logins for the requested hosts, closest first; ties keep their order. Apple names the
	/// page's host and then its parent domains, most specific first. A `sibling` is for another host
	/// of the same site: fine to offer, but not the login to put the page's password on unasked.
	static func closest<C: HostCandidate>(_ logins: [C], _ requested: [String]) -> [(login: C, sibling: Bool)] {
		let fits = fitHosts(
			logins: logins.map {
				LoginHosts(hosts: $0.services, rules: $0.hostRules ?? [], subdomainMatch: $0.subdomainMatch)
			},
			page: Array(requested.prefix(1)),
			parents: Array(requested.dropFirst())
		)
		return zip(logins, fits).enumerated()
			.compactMap { item in item.element.1.map { (fit: $0, index: item.offset, login: item.element.0) } }
			.sorted { ($0.fit.rank, $0.index) < ($1.fit.rank, $1.index) }
			.map { ($0.login, $0.fit.sibling) }
	}
}
