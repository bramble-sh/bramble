// The iOS extension's password rules and generator: run with `pnpm test:appex` in clients/desktop.
// Parser cases mirror Apple's PasswordRulesParserTest.js (password-manager-resources).
import Foundation

@main
struct PasswordRulesTests {
	static var failures = 0

	static func check(_ ok: Bool, _ what: String, line: Int = #line) {
		if !ok {
			failures += 1
			print("FAIL line \(line): \(what)")
		}
	}

	static func rules(_ s: String) -> PasswordRules { PasswordRules.parse(s) }

	static let words = ["apple", "bramble", "cedar", "dune", "ember", "fjord", "grove", "heath"]

	static func main() {
		parsing()
		accepting()
		generating()
		settings()
		wordlist()
		if failures > 0 {
			print("\(failures) failure(s)")
			exit(1)
		}
		print("password rules: all checks passed")
	}

	static func parsing() {
		check(rules("") == .none, "empty input narrows nothing")
		check(rules("   ") == .none, "whitespace narrows nothing")

		let upper = rules("    required: upper")
		check(upper.required == [PasswordRules.upper] && upper.allowed == PasswordRules.upper, "required copies into allowed")
		check(rules("required: uPPeR").required == [PasswordRules.upper], "class names ignore case")
		check(rules("maxLENGTH: 7") == .none, "rule names are case-sensitive, and an unknown one voids the string")
		check(rules("minlength: 8; foo: bar") == .none, "an unknown property voids the string")

		let allowedOnly = rules("allowed:upper")
		check(allowedOnly.required.isEmpty && allowedOnly.allowed == PasswordRules.upper, "allowed alone requires nothing")

		let merged = rules("required: upper; allowed: upper; allowed: lower")
		check(merged.allowed == PasswordRules.upper.union(PasswordRules.lower), "allowed rules merge")

		check(rules("max-consecutive: 5; max-consecutive: 3").maxConsecutive == 3, "smallest max-consecutive")
		check(rules("max-repeating: 2; max-consecutive: 4").maxConsecutive == 2, "max-repeating limits runs too")
		check(rules("max-sequential: 3; max-sequential: 1; max-sequential: 5").maxSequential == 1, "smallest max-sequential")
		check(rules("minlength: 12; minlength: 7; minlength: 23").minLength == 23, "largest minlength")
		check(rules("maxlength: 10; maxlength: 7; maxlength: 12").maxLength == 7, "smallest maxlength")
		check(rules("minlength: 0").minLength == nil, "zero reads as unset")
		check(rules("minlength: 12 ; maxlength: 73 ;").maxLength == 73, "trailing separators and spaces")
		check(rules("required: upper;;;").required.count == 1, "repeated separators")
		check(rules("required: upper d") == .none, "junk after a value voids the string")
		check(rules("required: ; required: upper").required == [PasswordRules.upper], "an empty required is dropped")

		// Required sets AND; the classes inside one OR.
		let either = rules("required: upper, digit; required: [*&^]")
		check(either.required.count == 2, "two required sets")
		check(either.required[0] == PasswordRules.upper.union(PasswordRules.digits), "one set is the OR of its classes")
		check(either.required[1] == Set("*&^"), "a custom class is its characters")

		// Custom classes, as Apple's parser reads them.
		check(rules("allowed: [-ab]").allowed == Set("-ab"), "a leading dash is kept")
		check(rules("allowed: [a-b]").allowed == Set("ab"), "a dash anywhere else is dropped")
		check(rules("allowed: [abc]]").allowed == Set("abc]"), "]] at the end is a literal ]")
		check(rules("allowed: [供应A商B责任C进展]").allowed == Set("ABC"), "non-ASCII is skipped")
		check(rules("allowed: [供应商责任进展]").allowed == nil, "a class of only non-ASCII narrows nothing")
		check(rules("required: upper, [abc").required == [PasswordRules.upper], "an unclosed class is dropped, not its statement")

		check(rules("required: unicode; required: digit").allowed == nil, "unicode allows anything")
		check(PasswordRules.special.contains(" ") && PasswordRules.special.contains("~") && !PasswordRules.special.contains("a"),
			"special is every printable non-alphanumeric")

		check(
			PasswordRules.pick(quirks: "minlength: 10", field: "minlength: 20", confirm: nil).minLength == 10,
			"quirks win over the field")
		check(
			PasswordRules.pick(quirks: "  ", field: "minlength: 20", confirm: "minlength: 30").minLength == 20,
			"the field wins over the confirm field")
		check(PasswordRules.pick(quirks: nil, field: nil, confirm: nil) == .none, "no rules at all")
	}

	static func accepting() {
		let r = rules("required: upper; required: digit; allowed: lower; minlength: 6; maxlength: 8; max-consecutive: 2")
		check(r.accepts("abcD1x"), "keeps every rule")
		check(!r.accepts("abcdex"), "misses a required set")
		check(!r.accepts("abcD1!"), "a character not allowed")
		check(!r.accepts("aD1"), "too short")
		check(!r.accepts("abcdD1xyz"), "too long")
		check(!r.accepts("aaaD1x"), "three of one character in a row")
		let seq = rules("max-sequential: 2")
		check(seq.accepts("acegik") && !seq.accepts("xabcx") && !seq.accepts("x321x"), "runs counting up or down")
	}

	static func generating() {
		let plain = GeneratorSettings()
		for _ in 0..<50 {
			guard let pw = PasswordGenerator.password(rules: .none, settings: plain, alphanumeric: false) else {
				check(false, "default settings always generate")
				break
			}
			check(pw.count == 20, "default length: \(pw)")
			check(pw.contains(where: PasswordRules.upper.contains) && pw.contains(where: PasswordRules.lower.contains)
				&& pw.contains(where: PasswordRules.digits.contains) && pw.contains(where: PasswordRules.special.contains),
				"one of every class: \(pw)")
			check(pw.allSatisfy(Set(GeneratorSettings.defaultSymbols).union(PasswordRules.upper).union(PasswordRules.lower)
				.union(PasswordRules.digits).contains), "only the person's symbols: \(pw)")
		}

		// A site's rules win over the person's classes and length.
		let site = rules("required: lower; required: upper; required: digit; required: [-().&@?'#,/\"+]; maxlength: 16; max-consecutive: 2")
		for _ in 0..<50 {
			guard let pw = PasswordGenerator.password(rules: site, settings: plain, alphanumeric: false) else {
				check(false, "the site's rules can be kept")
				break
			}
			check(site.accepts(pw) && pw.count == 16, "keeps the site's rules at its cap: \(pw)")
		}

		// The whole special class stands in as the person's symbol set: no space, quote or backslash.
		var custom = GeneratorSettings()
		custom.symbolSet = "!#"
		let anySpecial = rules("required: special; allowed: upper, lower, digit")
		for _ in 0..<50 {
			let pw = PasswordGenerator.password(rules: anySpecial, settings: custom, alphanumeric: false) ?? ""
			let symbols = pw.filter { PasswordRules.special.contains($0) }
			check(!symbols.isEmpty && symbols.allSatisfy(Set("!#").contains), "the person's symbols for special: \(pw)")
		}

		check(PasswordGenerator.password(rules: anySpecial, settings: plain, alphanumeric: true) == nil,
			"no letters-and-numbers password where a symbol is required")
		let noSymbols = rules("allowed: upper, lower, digit")
		check(PasswordGenerator.password(rules: noSymbols, settings: plain, alphanumeric: false) == nil,
			"no strong password where symbols aren't allowed")
		check(PasswordGenerator.password(rules: noSymbols, settings: plain, alphanumeric: true).map(noSymbols.accepts) == true,
			"letters and numbers where symbols aren't allowed")
		check(rules("required: digit; maxlength: 0").maxLength == nil, "a zero maxlength is unset")
		let wild = try! JSONDecoder().decode(
			GeneratorSettings.self, from: Data(#"{"length":1e300,"words":-1e300}"#.utf8))
		check(wild.length == 128 && wild.words == 3, "a stored length no Int holds is brought into range")

		let short = rules("minlength: 30")
		check(PasswordGenerator.password(rules: short, settings: plain, alphanumeric: false)?.count == 30, "the site's minimum")

		var unambiguous = GeneratorSettings()
		unambiguous.avoidAmbiguous = true
		for _ in 0..<20 {
			let pw = PasswordGenerator.password(rules: .none, settings: unambiguous, alphanumeric: false) ?? "I"
			check(!pw.contains(where: Set("Il1|O0o").contains), "no look-alikes: \(pw)")
		}

		// Passphrases.
		let phrase = PasswordGenerator.passphrase(rules: .none, settings: plain, words: words) ?? ""
		check(phrase.split(separator: "-").count == 5, "five words by default: \(phrase)")
		// Required classes are the only ones allowed unless `allowed` adds more (Apple's reading).
		check(PasswordGenerator.passphrase(rules: rules("required: upper; required: digit"), settings: plain, words: words) == nil,
			"no passphrase from upper and digits alone")
		let strict = rules("required: upper; required: digit; allowed: lower, [-]; minlength: 12")
		for _ in 0..<20 {
			let p = PasswordGenerator.passphrase(rules: strict, settings: plain, words: words)
			check(p.map(strict.accepts) == true, "capitalized with a digit when the site needs them: \(p ?? "nil")")
		}
		let capped = rules("maxlength: 20")
		let fewer = PasswordGenerator.passphrase(rules: capped, settings: plain, words: words)
		check(fewer.map(capped.accepts) == true, "fewer words under a cap: \(fewer ?? "nil")")
		check(PasswordGenerator.passphrase(rules: rules("maxlength: 8"), settings: plain, words: words) == nil,
			"no passphrase fits eight characters")
		check(PasswordGenerator.passphrase(rules: .none, settings: plain, words: []) == nil, "no words, no passphrase")

		// Order: the person's kind first.
		let kinds = PasswordGenerator.candidates(rules: .none, settings: plain) { words }.map(\.kind)
		check(kinds == [.strong, .alphanumeric, .passphrase], "strong first by default: \(kinds)")
		var phraser = GeneratorSettings()
		phraser.mode = "passphrase"
		check(PasswordGenerator.candidates(rules: .none, settings: phraser) { words }.first?.kind == .passphrase,
			"a passphrase first for someone who uses them")
		var plainer = GeneratorSettings()
		plainer.symbols = false
		check(PasswordGenerator.candidates(rules: .none, settings: plainer) { words }.first?.kind == .alphanumeric,
			"letters and numbers first for someone who turned symbols off")
		check(PasswordGenerator.candidates(rules: anySpecial, settings: plain) { words }.map(\.kind) == [.strong, .passphrase],
			"what the site can take")
		check(PasswordGenerator.preferred(settings: phraser) { words }.contains("-"), "New login follows the person's mode")
	}

	/// The extension's copy of the passphrase words is the app's, word for word.
	static func wordlist() {
		let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
			.appendingPathComponent("../../../../..").standardized
		let shipped = EffWordlist.words(at: root.appendingPathComponent("clients/mobile/ios/App/AutoFillProbe/eff-wordlist.txt"))
		let source = (try? String(contentsOf: root.appendingPathComponent("packages/core/src/util/wordlist-eff.ts"), encoding: .utf8)) ?? ""
		let literal = source.components(separatedBy: "const WORDS =").last?.components(separatedBy: ";").first ?? ""
		var app = ""
		for (i, part) in literal.components(separatedBy: "\"").enumerated() where i % 2 == 1 { app += part }
		check(shipped.count == 7776, "7776 words shipped: \(shipped.count)")
		check(shipped == app.split(separator: " ").map(String.init), "eff-wordlist.txt matches wordlist-eff.ts")
	}

	static func settings() {
		func decode(_ json: String) -> GeneratorSettings? {
			try? JSONDecoder().decode(GeneratorSettings.self, from: Data(json.utf8))
		}
		check(decode("{}") == GeneratorSettings(), "missing fields are the defaults")
		let s = decode(#"{"mode":"passphrase","length":500,"symbols":false,"symbolSet":"  ","words":2,"separator":"++++"}"#)
		check(s?.mode == "passphrase" && s?.length == 128 && s?.symbols == false, "values clamp: \(String(describing: s))")
		check(s?.symbolSet == GeneratorSettings.defaultSymbols, "a blank symbol set is the default")
		check(s?.words == 3 && s?.separator == "+++", "words and separator clamp")
		check(decode(#"{"length":"long"}"#)?.length == 20, "a malformed field is its default")
	}
}
