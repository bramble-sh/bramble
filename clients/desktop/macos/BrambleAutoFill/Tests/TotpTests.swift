// One-time codes for AutoFill, through the Rust core's Swift binding: run with `pnpm test:appex` in
// clients/desktop.
import Foundation

@main
struct TotpTests {
	static var failures = 0

	static func check(_ ok: Bool, _ what: String, line: Int = #line) {
		if !ok {
			failures += 1
			print("FAIL line \(line): \(what)")
		}
	}

	static func main() throws {
		// The cases packages/core/src/util/totp.ts made. Where a case has `native` under `except`,
		// that is what core-rust's totp.rs does instead.
		let file = URL(fileURLWithPath: CommandLine.arguments[1])
			.appendingPathComponent("packages/core/src/util/totp.vectors.json")
		let vectors = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as! [String: Any]
		let times = vectors["times"] as! [TimeInterval]
		let cases = vectors["cases"] as! [[String: Any]]
		check(!cases.isEmpty, "no cases")
		for one in cases {
			let except = one["except"] as? [String: Any]
			let want = (except?["native"] ?? one["codes"]) as? [String]
			let key = one["key"] as! String
			let got = times.map { Totp.generate(key, now: Date(timeIntervalSince1970: $0)) }
			check(got == want ?? times.map { _ in nil }, "\(one["name"]!): \(got)")
		}

		let key = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
		let at = { (seconds: TimeInterval) in Totp.generate(key, now: Date(timeIntervalSince1970: seconds)) }
		check(Totp.generate(nil) == nil && Totp.generate(" ") == nil, "no key")
		check(at(59.9) == "287082", "within the second")
		check(at(-59) == at(0), "a clock before 1970 is read as 1970")
		check(at(.infinity) == nil && at(.nan) == nil && at(1e30) == nil, "no clock to speak of")

		if failures > 0 {
			print("\(failures) check(s) failed")
			exit(1)
		}
		print("totp: all checks passed")
	}
}
