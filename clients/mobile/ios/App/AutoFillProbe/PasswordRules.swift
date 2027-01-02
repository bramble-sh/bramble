// Apple's password rules language (the `passwordrules` attribute and its quirks list), parsed as
// Apple's reference parser does (password-manager-resources, tools/PasswordRulesParser, MIT), and
// the generator behind the system's "strong password" and the picker's New login. Pure, so
// `pnpm test:appex` in clients/desktop runs it. docs/ios-generate-save-insert.md.

import Foundation

struct PasswordRules: Equatable {
	/// Each set must lend the password at least one character.
	var required: [Set<Character>] = []
	/// The characters a password may hold; nil when the rules don't narrow them.
	var allowed: Set<Character>?
	var minLength: Int?
	var maxLength: Int?
	/// The longest run of one character repeated (`max-consecutive`, `max-repeating`).
	var maxConsecutive: Int?
	/// The longest run of characters counting up or down, like "abc" or "321" (`max-sequential`).
	var maxSequential: Int?

	static let none = PasswordRules()

	/// Whether the rules say which characters to use, rather than only how many.
	var narrowsCharacters: Bool { !required.isEmpty || allowed != nil }

	/// The site's rules for a request: Apple's curated quirks first (they exist because the site's own
	/// attribute is missing or wrong), then the password field's, then the confirm field's.
	static func pick(quirks: String?, field: String?, confirm: String?) -> PasswordRules {
		for source in [quirks, field, confirm] {
			guard let source, !source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
			let rules = parse(source)
			if rules != .none { return rules }
		}
		return .none
	}

	/// Whether `password` keeps every rule.
	func accepts(_ password: String) -> Bool {
		let chars = Array(password)
		if let allowed, !chars.allSatisfy(allowed.contains) { return false }
		for set in required where !chars.contains(where: set.contains) { return false }
		if let minLength, chars.count < minLength { return false }
		if let maxLength, chars.count > maxLength { return false }
		if let maxConsecutive, Self.longestRun(chars, step: 0) > maxConsecutive { return false }
		if let maxSequential,
			max(Self.longestRun(chars, step: 1), Self.longestRun(chars, step: -1)) > maxSequential
		{
			return false
		}
		return true
	}

	/// The longest stretch where each character's code is the previous one's plus `step`.
	private static func longestRun(_ chars: [Character], step: Int) -> Int {
		var longest = chars.isEmpty ? 0 : 1
		var run = 1
		var prev: Int?
		for c in chars {
			let code = c.unicodeScalars.first.map { Int($0.value) } ?? -1
			if let p = prev, code == p + step {
				run += 1
				longest = max(longest, run)
			} else {
				run = 1
			}
			prev = code
		}
		return longest
	}
}

// MARK: - Parser

extension PasswordRules {
	static let upper = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZ")
	static let lower = Set("abcdefghijklmnopqrstuvwxyz")
	static let digits = Set("0123456789")
	/// Every printable ASCII character, space included.
	static let printable = Set((0x20...0x7E).map { Character(UnicodeScalar(UInt8($0))) })
	/// Apple's `special`: every printable that is not a letter or a digit, space included.
	static let special = printable.subtracting(upper).subtracting(lower).subtracting(digits)

	private enum Value {
		case set(Set<Character>)
		case number(Int)
	}

	/// The rules in `input`. As Apple's parser: a statement it can't read is skipped, but a broken
	/// separator or an unknown property name throws the whole string away.
	static func parse(_ input: String) -> PasswordRules {
		var parser = Parser(Array(input))
		guard let statements = parser.statements() else { return .none }
		var rules = PasswordRules()
		var allowed: Set<Character> = []
		for (name, value) in statements {
			switch (name, value) {
			case ("required", .set(let set)):
				if !set.isEmpty { rules.required.append(set) }
				allowed.formUnion(set)
			case ("allowed", .set(let set)):
				allowed.formUnion(set)
			case ("minlength", .number(let n)):
				rules.minLength = max(rules.minLength ?? 0, n)
			case ("maxlength", .number(let n)):
				rules.maxLength = min(rules.maxLength ?? n, n)
			case ("max-consecutive", .number(let n)), ("max-repeating", .number(let n)):
				rules.maxConsecutive = min(rules.maxConsecutive ?? n, n)
			case ("max-sequential", .number(let n)):
				rules.maxSequential = min(rules.maxSequential ?? n, n)
			default:
				break
			}
		}
		// No `allowed` and no `required` means any printable, which narrows nothing.
		rules.allowed = allowed.isEmpty || allowed == printable ? nil : allowed
		return rules
	}

	private struct Parser {
		let s: [Character]
		var i = 0
		init(_ s: [Character]) { self.s = s }

		static let ruleNames: Set<String> = [
			"required", "allowed", "max-consecutive", "max-repeating", "max-sequential", "minlength", "maxlength",
		]

		/// Nil when the string as a whole is malformed (Apple's parser returns null there).
		mutating func statements() -> [(String, Value)]? {
			var out: [(String, Value)] = []
			skipSpace()
			while i < s.count {
				guard isIdentifier(s[i]) else { return out }
				if let statement = rule() { out.append(statement) }
				skipSpace()
				if i >= s.count { break }
				guard s[i] == ";" else { return nil }
				i += 1
				skipSpace()
			}
			return out
		}

		private mutating func rule() -> (String, Value)? {
			let name = identifier()
			guard Self.ruleNames.contains(name) else {
				// Left where it started, so the caller finds no ";" and gives up on the string.
				i -= name.count
				return nil
			}
			guard i < s.count, s[i] == ":" else { return nil }
			i += 1
			skipSpace()
			if i >= s.count || s[i] == ";" { return nil }
			switch name {
			case "required", "allowed":
				return classes().map { (name, .set($0)) }
			default:
				return integer().map { (name, .number($0)) }
			}
		}

		private mutating func classes() -> Set<Character>? {
			var set: Set<Character> = []
			while true {
				if isIdentifier(s[i]) {
					let start = i
					guard let named = Self.named(identifier()) else {
						i = start
						return nil
					}
					set.formUnion(named)
				} else if s[i] == "[" {
					// An unclosed class is dropped, not the statement, as in Apple's parser.
					if let custom = customClass() { set.formUnion(custom) }
				} else {
					return nil
				}
				skipSpace()
				if i >= s.count || s[i] == ";" { return set }
				guard s[i] == "," else { return nil }
				i += 1
				skipSpace()
				if i >= s.count { return nil }
			}
		}

		private static func named(_ name: String) -> Set<Character>? {
			switch name.lowercased() {
			case "upper": return PasswordRules.upper
			case "lower": return PasswordRules.lower
			case "digit": return PasswordRules.digits
			case "special": return PasswordRules.special
			// A generator can only draw printable ASCII, so `unicode` is read as that.
			case "ascii-printable", "unicode": return PasswordRules.printable
			default: return nil
			}
		}

		/// `[...]`: printable ASCII only; a "-" only first; a literal "]" written "]]" at the end.
		private mutating func customClass() -> Set<Character>? {
			i += 1
			guard i < s.count else { return nil }
			let first = i
			var chars: [Character] = []
			repeat {
				let c = s[i]
				if !PasswordRules.printable.contains(c) || (c == "-" && i > first) {
					i += 1
					continue
				}
				chars.append(c)
				i += 1
				if c == "]" { break }
			} while i < s.count
			if (i < s.count && s[i] != "]") || (i == s.count && s[i - 1] == "]") {
				chars.removeLast()
				return Set(chars)
			}
			if i < s.count && s[i] == "]" {
				i += 1
				return Set(chars)
			}
			return nil
		}

		private mutating func integer() -> Int? {
			guard i < s.count, s[i].isASCII, s[i].isNumber else { return nil }
			var n = 0
			while i < s.count, s[i].isASCII, let d = s[i].wholeNumberValue {
				let (next, overflow) = n.multipliedReportingOverflow(by: 10)
				if overflow || next > Int(Int32.max) {
					while i < s.count, s[i].isASCII, s[i].isNumber { i += 1 }
					return nil
				}
				n = next + d
				i += 1
			}
			skipSpace()
			guard i >= s.count || s[i] == ";" else { return nil }
			// Zero reads as unset, as in Apple's parser.
			return n == 0 ? nil : n
		}

		private mutating func identifier() -> String {
			var out = ""
			while i < s.count, isIdentifier(s[i]) {
				out.append(s[i])
				i += 1
			}
			return out
		}

		private mutating func skipSpace() {
			while i < s.count, [" ", "\u{0C}", "\n", "\r", "\t"].contains(s[i]) { i += 1 }
		}

		private func isIdentifier(_ c: Character) -> Bool {
			c == "-" || (c.isASCII && c.isLetter)
		}
	}
}

// MARK: - The person's generator settings

/// The app's generator settings (packages/core/src/util/password-gen.ts), as the app mirrors them to
/// the App Group. Anything missing or out of range reads as the app's default.
struct GeneratorSettings: Decodable, Equatable {
	var mode = "password"
	var length = 20
	var lowercase = true
	var uppercase = true
	var digits = true
	var symbols = true
	var avoidAmbiguous = false
	var symbolSet = GeneratorSettings.defaultSymbols
	var words = 5
	var separator = "-"
	var capitalize = false
	var wordNumber = false

	static let defaultSymbols = "!@#$%^&*()_+-=[]{}|;:,.<>?"

	init() {}

	init(from decoder: Decoder) throws {
		let c = try decoder.container(keyedBy: CodingKeys.self)
		let d = GeneratorSettings()
		func num(_ key: CodingKeys, _ range: ClosedRange<Int>, _ fallback: Int) -> Int {
			guard let v = try? c.decodeIfPresent(Double.self, forKey: key), v.isFinite else { return fallback }
			// In range first: Int traps on a number it can't hold.
			return Int(min(Double(range.upperBound), max(Double(range.lowerBound), v.rounded())))
		}
		func flag(_ key: CodingKeys, _ fallback: Bool) -> Bool {
			(try? c.decodeIfPresent(Bool.self, forKey: key)) ?? fallback
		}
		mode = (try? c.decodeIfPresent(String.self, forKey: .mode)) ?? d.mode
		length = num(.length, 8...128, d.length)
		lowercase = flag(.lowercase, d.lowercase)
		uppercase = flag(.uppercase, d.uppercase)
		digits = flag(.digits, d.digits)
		symbols = flag(.symbols, d.symbols)
		avoidAmbiguous = flag(.avoidAmbiguous, d.avoidAmbiguous)
		let set = (try? c.decodeIfPresent(String.self, forKey: .symbolSet)) ?? ""
		symbolSet = set.trimmingCharacters(in: .whitespaces).isEmpty ? d.symbolSet : set
		words = num(.words, 3...12, d.words)
		separator = String(((try? c.decodeIfPresent(String.self, forKey: .separator)) ?? d.separator).prefix(3))
		capitalize = flag(.capitalize, d.capitalize)
		wordNumber = flag(.wordNumber, d.wordNumber)
	}

	private enum CodingKeys: String, CodingKey {
		case mode, length, lowercase, uppercase, digits, symbols, avoidAmbiguous, symbolSet, words, separator
		case capitalize, wordNumber
	}
}

// MARK: - Generator

/// The app's passphrase words (EFF large list), shipped in the extension as eff-wordlist.txt, one per
/// line; a test keeps it identical to packages/core/src/util/wordlist-eff.ts.
enum EffWordlist {
	static func words(at url: URL?) -> [String] {
		guard let url, let text = try? String(contentsOf: url, encoding: .utf8) else { return [] }
		return text.split(whereSeparator: \.isNewline).map(String.init)
	}

	/// Read when first asked for: most requests never want a passphrase.
	static let bundled: [String] = words(at: Bundle.main.url(forResource: "eff-wordlist", withExtension: "txt"))
}

/// Draws from SystemRandomNumberGenerator (the OS CSPRNG): randomElement and shuffled pick
/// without modulo bias.
enum PasswordGenerator {
	enum Kind: Equatable {
		case strong
		case alphanumeric
		case passphrase
	}

	private static let ambiguous = Set("Il1|O0o")
	private static let attempts = 200

	/// Up to one password of each kind that keeps `rules`, the person's preferred kind first.
	static func candidates(
		rules: PasswordRules, settings: GeneratorSettings, wordlist: () -> [String]
	) -> [(kind: Kind, value: String)] {
		order(settings).compactMap { kind in
			make(kind, rules: rules, settings: settings, wordlist: wordlist).map { (kind, $0) }
		}
	}

	/// The person's preferred kind, with no site to answer to: the picker's New login.
	static func preferred(settings: GeneratorSettings, wordlist: () -> [String]) -> String {
		for kind in order(settings) {
			if let value = make(kind, rules: .none, settings: settings, wordlist: wordlist) { return value }
		}
		return password(rules: .none, settings: GeneratorSettings(), alphanumeric: false) ?? ""
	}

	private static func order(_ settings: GeneratorSettings) -> [Kind] {
		if settings.mode == "passphrase" { return [.passphrase, .strong, .alphanumeric] }
		return settings.symbols ? [.strong, .alphanumeric, .passphrase] : [.alphanumeric, .strong, .passphrase]
	}

	private static func make(
		_ kind: Kind, rules: PasswordRules, settings: GeneratorSettings, wordlist: () -> [String]
	) -> String? {
		switch kind {
		case .strong: return password(rules: rules, settings: settings, alphanumeric: false)
		case .alphanumeric: return password(rules: rules, settings: settings, alphanumeric: true)
		case .passphrase: return passphrase(rules: rules, settings: settings, words: wordlist())
		}
	}

	/// A character password, or nil when none can keep the rules. `alphanumeric` leaves symbols out,
	/// and gives up when the site requires one. A strong one always has symbols, even if the
	/// person's own settings drop them: that is what the kind promises.
	static func password(rules: PasswordRules, settings: GeneratorSettings, alphanumeric: Bool) -> String? {
		let userSymbols = Set(settings.symbolSet).intersection(PasswordRules.special).subtracting([" "])
		var required: [Set<Character>]
		var pool: Set<Character>
		if rules.narrowsCharacters {
			// A site that allows the whole special class takes the person's symbols in its place:
			// the class holds space, quotes and backslash, which too many forms then reject.
			func usable(_ set: Set<Character>) -> Set<Character> {
				var s = set
				if PasswordRules.special.isSubset(of: s) { s = s.subtracting(PasswordRules.special).union(userSymbols) }
				s.remove(" ")
				return s.isEmpty ? set : s
			}
			required = rules.required.map(usable)
			pool = usable(rules.allowed ?? PasswordRules.printable).union(required.reduce(Set<Character>(), { $0.union($1) }))
		} else {
			var classes: [Set<Character>] = []
			if settings.lowercase { classes.append(PasswordRules.lower) }
			if settings.uppercase { classes.append(PasswordRules.upper) }
			if settings.digits { classes.append(PasswordRules.digits) }
			if !alphanumeric { classes.append(userSymbols.isEmpty ? Set(GeneratorSettings.defaultSymbols) : userSymbols) }
			if classes.allSatisfy({ PasswordRules.special.isSuperset(of: $0) }) { classes.append(PasswordRules.lower) }
			required = classes
			pool = classes.reduce(Set<Character>(), { $0.union($1) })
		}
		if alphanumeric {
			let alnum = PasswordRules.upper.union(PasswordRules.lower).union(PasswordRules.digits)
			required = required.map { $0.intersection(alnum) }
			if required.contains(where: \.isEmpty) { return nil }
			pool.formIntersection(alnum)
		}
		if settings.avoidAmbiguous {
			let clear = required.map { $0.subtracting(ambiguous) }
			if !clear.contains(where: \.isEmpty), !pool.subtracting(ambiguous).isEmpty {
				required = clear
				pool.subtract(ambiguous)
			}
		}
		// A site that takes no symbols gets the letters-and-numbers one only.
		guard !pool.isEmpty, alphanumeric || !pool.isDisjoint(with: PasswordRules.special) else { return nil }
		let length = targetLength(settings.length, rules: rules, floor: required.count)
		let poolChars = Array(pool)
		let requiredChars = required.map(Array.init)
		for _ in 0..<attempts {
			var out = requiredChars.compactMap { $0.randomElement() }
			while out.count < length, let c = poolChars.randomElement() { out.append(c) }
			let candidate = String(out.shuffled())
			if rules.accepts(candidate) { return candidate }
		}
		return nil
	}

	/// A passphrase from `words` in the person's style; if that can't keep the rules, with each word
	/// capitalized and a digit added, and then with fewer words. Nil when nothing fits.
	static func passphrase(rules: PasswordRules, settings: GeneratorSettings, words: [String]) -> String? {
		guard !words.isEmpty else { return nil }
		var styles = [settings]
		var strict = settings
		strict.capitalize = true
		strict.wordNumber = true
		if strict.separator.isEmpty { strict.separator = "-" }
		if strict != settings { styles.append(strict) }
		for style in styles {
			for count in stride(from: style.words, through: 3, by: -1) {
				for _ in 0..<(attempts / 10) {
					let candidate = phrase(count: count, style: style, words: words)
					if rules.accepts(candidate) { return candidate }
				}
				// Fewer words only help a site that caps the length.
				if rules.maxLength == nil { break }
			}
		}
		return nil
	}

	private static func phrase(count: Int, style: GeneratorSettings, words: [String]) -> String {
		var picked = (0..<count).compactMap { _ in words.randomElement() }.map {
			style.capitalize ? $0.prefix(1).uppercased() + $0.dropFirst() : $0
		}
		if style.wordNumber, let at = picked.indices.randomElement() {
			picked[at] += String(Int.random(in: 0...9))
		}
		return picked.joined(separator: style.separator)
	}

	private static func targetLength(_ wanted: Int, rules: PasswordRules, floor: Int) -> Int {
		var length = min(128, max(8, wanted))
		if let min = rules.minLength { length = max(length, min) }
		if let max = rules.maxLength { length = min(length, max) }
		return max(length, floor)
	}
}
