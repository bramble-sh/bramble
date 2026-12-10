// One-time codes for AutoFill: run with `pnpm test:appex` in clients/desktop.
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

	static let times: [TimeInterval] = [59, 1_111_111_109, 1_234_567_890, 2_000_000_000, 20_000_000_000]
	static let jbswy = ["996554", "071271", "742275", "890699", "752434"]
	static let steam = ["2YXGV", "CWDGV", "K8G5W", "HNCVQ", "M9WG3"]
	static let sha512Key =
		"GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA"

	static func codes(_ key: String) -> [String?] {
		times.map { Totp.generate(key, now: Date(timeIntervalSince1970: $0)) }
	}

	static func main() {
		// Produced by packages/core/src/util/totp.ts (parseTotp, then totpAt) at each of `times`,
		// the same codes clients/desktop/src-tauri/src/totp.rs pins.
		let cases: [(String, [String])] = [
			("JBSWY3DPEHPK3PXP", jbswy),
			("jbsw y3dp-ehpk 3pxp", jbswy),
			("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", ["287082", "081804", "005924", "279037", "353130"]),
			("otpauth://totp/GitHub:octocat?secret=JBSWY3DPEHPK3PXP&issuer=GitHub", jbswy),
			("otpauth://totp/?secret=JBSW%20Y3DP%20EHPK%203PXP&period=30.0", jbswy),
			("otpauth://totp/X?secret=JBSW+Y3DP+EHPK+3PXP", jbswy),
			(
				"otpauth://totp/X?secret=\(sha512Key)&algorithm=sha-512&digits=8&period=60",
				["47562277", "64529471", "68546314", "76738871", "76050559"]
			),
			(
				"otpauth://totp/X?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA&algorithm=SHA256&digits=8",
				["46119246", "68084774", "91819424", "90698825", "77737706"]
			),
			(
				"otpauth://totp/X?SECRET=JBSWY3DPEHPK3PXP&Algorithm=SHA2-384&digits=10",
				["1124302495", "0713639456", "1930228093", "1186539320", "0154098039"]
			),
			("otpauth://totp/Steam:me?secret=JBSWY3DPEHPK3PXP&encoder=steam", steam),
			("otpauth://steam/me?secret=JBSWY3DPEHPK3PXP", steam),
			("steam://JBSWY3DPEHPK3PXP", steam),
			("JBSWY3DPEHPK3PXP====", jbswy),
			// A repeated parameter takes its last value, whatever its case, as the app reads it.
			("otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=60&PERIOD=30", jbswy),
			("otpauth://totp/X?secret=AAAA&digits=8&SECRET=JBSWY3DPEHPK3PXP&Digits=6", jbswy),
		]
		for (key, want) in cases {
			check(codes(key) == want, "\(key): \(codes(key))")
		}

		for key in [
			"",
			"not base32!",
			"otpauth://hotp/X?secret=JBSWY3DPEHPK3PXP&counter=1",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&digits=11",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&digits=abc",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=0",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=1e-300",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=0.5",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=30.5",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=-30",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=inf",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=0x1p4",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=30&period=0.001",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&algorithm=MD5",
			"otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&algorithm=SHA3-256",
			"otpauth://totp/X?secret====",
			// A `?` inside the label leaves no `secret` parameter.
			"otpauth://totp/a?b?secret=JBSWY3DPEHPK3PXP",
		] {
			check(codes(key).allSatisfy { $0 == nil }, "\(key) has no code: \(codes(key))")
		}

		// The app makes codes for SHA-224 keys; CryptoKit can't, so AutoFill offers none rather
		// than a wrong one.
		check(
			codes("otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&algorithm=SHA224&digits=7").allSatisfy { $0 == nil },
			"no SHA-224 code")

		if failures > 0 {
			print("\(failures) check(s) failed")
			exit(1)
		}
		print("totp: all checks passed")
	}
}
