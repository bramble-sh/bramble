// Which saved logins fit the page asking, and in what order: pure, so it is tested without the
// Rust core (pnpm test:appex in clients/desktop). Shared by the iOS and macOS extensions.

import AuthenticationServices
import Foundation

enum AutofillMatch {
	/// The hosts a request names. Only a domain or URL names one: an app identifier (iOS and
	/// macOS 26.2) is an App ID the app chose, so read as a host it could name itself after any site.
	static func hosts(_ ids: [ASCredentialServiceIdentifier]) -> [String] {
		ids.filter { $0.type == .domain || $0.type == .URL }
			.map { normalizeHost($0.identifier) }
			.filter { !$0.isEmpty }
	}

	static func normalizeHost(_ raw: String) -> String {
		var s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
		if s.isEmpty { return s }
		if let h = URL(string: s)?.host {
			s = h
		} else {
			if let r = s.range(of: "://") { s = String(s[r.upperBound...]) }
			if let slash = s.firstIndex(of: "/") { s = String(s[..<slash]) }
			if let q = s.firstIndex(of: "?") { s = String(s[..<q]) }
			if let colon = s.firstIndex(of: ":") { s = String(s[..<colon]) }
		}
		if s.hasPrefix("www.") { s = String(s.dropFirst(4)) }
		return s
	}

	// One saved host against one page host, both normalized, under the login's subdomain match
	// setting: "exact" is that host only, "subdomain" adds the hosts under it. Mirrors Android's
	// VaultReader.hostMatches.
	static func hostMatches(_ saved: String, _ page: String, _ mode: String?) -> Bool {
		switch mode {
		case "exact", "host": return saved == page
		case "subdomain": return saved == page || page.hasSuffix("." + saved)
		default: return saved == page || saved.hasSuffix("." + page) || page.hasSuffix("." + saved)
		}
	}

	static func matchesHosts(
		_ services: [String],
		hostRules: [String?]?,
		subdomainMatch: String?,
		requested: [String]
	) -> Bool {
		guard let pageHost = requested.first else { return false }
		let normalized = services.map(normalizeHost)
		for (i, saved) in normalized.enumerated() where !saved.isEmpty {
			let rule = (hostRules != nil && i < hostRules!.count) ? hostRules![i] : nil
			if rule == "never" && saved == pageHost { return false }
		}
		for (i, saved) in normalized.enumerated() where !saved.isEmpty {
			let rule = (hostRules != nil && i < hostRules!.count) ? hostRules![i] : nil
			if rule == "never" || rule == "extensionOnly" { continue }
			let mode = rule == "baseDomain" ? nil : (rule ?? subdomainMatch)
			if mode == "host" || mode == "exact" {
				if hostMatches(saved, pageHost, mode) { return true }
			} else if requested.contains(where: { hostMatches(saved, $0, mode) }) {
				return true
			}
		}
		return false
	}

	// How closely hosts fit the requested ones, lower first, for ordering the list (#183): the
	// same host (0), then parent domains nearest first, then hosts under it. Pure, on hosts
	// already through normalizeHost. Scores as Android's VaultReader.hostRank does, except that
	// Apple names the page's host and then its parent domains, most specific first: a later host
	// only counts when no earlier one fits, or the parent's own login ties with the page's.
	static func hostRank(_ services: [String], _ requested: [String]) -> Int {
		let labels = { (host: String) in host.split(separator: ".", omittingEmptySubsequences: false).count }
		for (i, w) in requested.enumerated() {
			var best = Int.max
			for s in services {
				if s == w { best = 0 }
				else if w.hasSuffix("." + s) { best = min(best, labels(w) - labels(s)) }
				else if s.hasSuffix("." + w) { best = min(best, 100 + labels(s) - labels(w)) }
			}
			if best < Int.max { return i * 1000 + best }
		}
		return Int.max
	}
}
