// The iOS extension's sealed pending logins: run with `pnpm test:appex` in clients/desktop.
import CryptoKit
import Foundation

@main
struct AutofillSealTests {
	static var failures = 0

	static func check(_ ok: Bool, _ what: String, line: Int = #line) {
		if !ok {
			failures += 1
			print("FAIL line \(line): \(what)")
		}
	}

	static func main() {
		guard #available(macOS 26.0, *) else {
			print("autofill seal: skipped (needs macOS 26)")
			return
		}
		run()
		if failures > 0 {
			print("\(failures) failure(s)")
			exit(1)
		}
		print("autofill seal: all checks passed")
	}

	@available(macOS 26.0, *)
	static func run() {
		let vek = Data((0..<32).map { UInt8($0) })
		let other = Data((0..<32).map { UInt8(255 - $0) })
		do {
			let pub = try AutofillSeal.publicKey(vek: vek)
			check(try AutofillSeal.publicKey(vek: vek) == pub, "one VEK, one key: nothing to store")
			check(try AutofillSeal.publicKey(vek: other) != pub, "another vault, another key")

			let text = #"{"password":"generated","session":"s1"}"#
			let record = try AutofillSeal.seal(Data(text.utf8), to: pub)
			check(AutofillSeal.isSealed(record) && record["iv"] != nil, "a named, sealed record")
			check(record["sealed"]?.contains("generated") == false, "the password isn't in the clear")

			let key = try AutofillSeal.privateKey(vek: vek)
			check(AutofillSeal.open(record, with: key).flatMap { String(data: $0, encoding: .utf8) } == text, "the VEK opens it")
			check(AutofillSeal.open(record, with: try AutofillSeal.privateKey(vek: other)) == nil, "another vault's VEK doesn't")

			var tampered = record
			tampered["sealed"] = Data(repeating: 1, count: 40).base64EncodedString()
			check(AutofillSeal.open(tampered, with: key) == nil, "a changed record doesn't open")

			// Turned back into ordinary VEK records, keeping order and what can't be opened.
			let ordinary: AppGroupHandoff.Record = ["iv": "a", "ciphertext": "x"]
			let foreign = try AutofillSeal.seal(Data("theirs".utf8), to: try AutofillSeal.publicKey(vek: other))
			let out = AutofillSeal.unsealed([ordinary, record, foreign], key: key) { plain in
				["iv": "new", "ciphertext": "enc(\(plain))"]
			}
			check(out.count == 3 && out[0] == ordinary, "ordinary records untouched")
			check(out[1] == ["iv": "new", "ciphertext": "enc(\(text))"], "sealed record re-encrypted: \(out[1])")
			check(out[2] == foreign, "another vault's sealed record left for it")
			check(AutofillSeal.unsealed([record], key: key) { _ in nil } == [record], "kept sealed when re-encrypting fails")

			// A login saved to another vault from the sheet's menu: this vault drops its sealed copy.
			let filled = try AutofillSeal.seal(
				Data(#"{"name":"example.com","password":"Gen-1","url":"https://example.com","username":""}"#.utf8), to: pub)
			let elsewhere = try AutofillSeal.seal(
				Data(#"{"name":"other.com","password":"Gen-1","url":"https://other.com","username":""}"#.utf8), to: pub)
			let drop = try AutofillSeal.drop(url: "https://example.com", password: "Gen-1", to: pub)
			check(AutofillSeal.isSealed(drop) && drop["sealed"]?.contains("Gen-1") == false, "a drop is sealed too")
			let dropped = AutofillSeal.unsealed([ordinary, filled, elsewhere, drop, foreign], key: key) { plain in
				["iv": "new", "ciphertext": "enc(\(plain))"]
			}
			check(dropped.count == 3 && dropped[0] == ordinary && dropped[2] == foreign, "the login and its drop go: \(dropped)")
			check(dropped[1]["ciphertext"]?.contains("other.com") == true, "another site's login with that password stays")
			let otherDrop = try AutofillSeal.drop(
				url: "https://example.com", password: "Gen-1", to: try AutofillSeal.publicKey(vek: other))
			check(
				AutofillSeal.unsealed([filled, otherDrop], key: key) { _ in ["iv": "new", "ciphertext": "x"] }
					== [["iv": "new", "ciphertext": "x"], otherDrop],
				"another vault's drop leaves this vault's login")
			check(
				AutofillSeal.unsealed([drop], key: key) { _ in ["iv": "new", "ciphertext": "x"] }.isEmpty,
				"a drop with nothing to drop goes once read")

			// A sealed login names its vault, so a save in another vault knows whom to tell. Drops name none,
			// so they never call for more drops.
			let forA = try AutofillSeal.seal(Data(text.utf8), to: pub, vault: "A")
			let forB = try AutofillSeal.seal(Data(text.utf8), to: try AutofillSeal.publicKey(vek: other), vault: "B")
			check(forA["vault"] == "A" && AutofillSeal.open(forA, with: key) != nil, "named, and still opens")
			check(drop["vault"] == nil, "a drop names no vault")
			check(AutofillSeal.waiting([ordinary, forA, drop, forB, forA]) == ["A", "B"], "the vaults with one waiting")
			check(AutofillSeal.waiting([ordinary, drop, record]).isEmpty, "none named, none waiting")
			check(
				AutofillSeal.unsealed([forA], key: key) { _ in ["iv": "new", "ciphertext": "x"] }
					== [["iv": "new", "ciphertext": "x"]],
				"once opened it's an ordinary record, waiting for no one")
		} catch {
			check(false, "threw: \(error)")
		}
	}
}
