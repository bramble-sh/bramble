import CryptoKit
import Foundation

// Computes a live TOTP code from a stored key, for one-time-code AutoFill (ProvidesOneTimeCodes).
// Reads a key the way util/totp.ts, android/.../Totp.kt and the desktop's totp.rs do, so a code
// filled here is the one the app shows: an `otpauth://totp/...` URI read loosely (#204), a Steam
// Guard key (`steam://`, `otpauth://steam/` or `encoder=steam`) or a bare base32 secret; RFC 6238
// defaults (SHA1, 6 digits, 30s). Only the code ever leaves here, never the seed. Returns nil for
// HOTP / garbage / anything the app refuses, so callers can skip the entry.
enum Totp {

	private static let steamAlphabet = Array("23456789BCDFGHJKMNPQRTVWXY")

	static func generate(_ key: String?, now: Date = Date()) -> String? {
		guard let raw = key?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
			return nil
		}
		let time = now.timeIntervalSince1970
		guard time.isFinite, time < 1e15 else { return nil }
		let seconds = time > 0 ? UInt64(time.rounded(.down)) : 0
		let lower = raw.lowercased()
		if lower.hasPrefix("steam://") {
			guard let secret = base32Decode(String(raw.dropFirst("steam://".count))) else { return nil }
			return steamCode(secret: secret, seconds: seconds)
		}
		guard lower.hasPrefix("otpauth://") else {
			guard let secret = base32Decode(raw) else { return nil }
			return digitsCode(secret: secret, counter: seconds / 30, algorithm: "SHA1", digits: 6)
		}
		let rest = raw.dropFirst("otpauth://".count).split(
			separator: "#", maxSplits: 1, omittingEmptySubsequences: false)[0]
		let query = rest.firstIndex(of: "?").map { rest[rest.index(after: $0)...] } ?? ""
		let kind = rest.prefix { $0 != "?" && $0 != "/" }.lowercased()
		let params = queryParams(query)
		let steam = kind == "steam" || params["encoder"]?.lowercased() == "steam"
		guard kind == "totp" || steam else { return nil }  // HOTP unsupported
		guard let given = params["secret"], let secret = base32Decode(given) else { return nil }
		if steam { return steamCode(secret: secret, seconds: seconds) }
		guard let period = wholeNumber(params["period"], 30), period >= 1,
			// The dynamic truncation yields 31 bits, so more than 10 digits is meaningless.
			let digits = wholeNumber(params["digits"], 6), (1...10).contains(digits),
			let algorithm = algorithm(params["algorithm"] ?? "SHA1")
		else { return nil }
		return digitsCode(
			secret: secret, counter: seconds / period, algorithm: algorithm, digits: Int(digits))
	}

	private static func digitsCode(secret: Data, counter: UInt64, algorithm: String, digits: Int)
		-> String?
	{
		guard let binary = truncate(secret: secret, counter: counter, algorithm: algorithm) else {
			return nil
		}
		let mod = UInt64(pow(10.0, Double(digits)))
		return String(format: "%0\(digits)llu", UInt64(binary) % mod)
	}

	private static func steamCode(secret: Data, seconds: UInt64) -> String? {
		guard var n = truncate(secret: secret, counter: seconds / 30, algorithm: "SHA1") else {
			return nil
		}
		var code = ""
		for _ in 0..<5 {
			code.append(steamAlphabet[Int(n % UInt32(steamAlphabet.count))])
			n /= UInt32(steamAlphabet.count)
		}
		return code
	}

	/// Query parameters by lowercased name, a later one winning, as `URLSearchParams` into a map.
	private static func queryParams(_ query: Substring) -> [String: String] {
		var params: [String: String] = [:]
		for pair in query.split(separator: "&") {
			let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
			params[formDecode(parts[0]).lowercased()] = parts.count > 1 ? formDecode(parts[1]) : ""
		}
		return params
	}

	/// `+` is a space, `%XX` a byte, and a `%` not followed by two hex digits stays as it is.
	private static func formDecode(_ s: Substring) -> String {
		let bytes = Array(s.utf8)
		let hex = { (b: UInt8) -> UInt8? in UInt8(String(UnicodeScalar(b)), radix: 16) }
		var out: [UInt8] = []
		var i = 0
		while i < bytes.count {
			if bytes[i] == UInt8(ascii: "+") {
				out.append(UInt8(ascii: " "))
			} else if bytes[i] == UInt8(ascii: "%"), i + 2 < bytes.count,
				let hi = hex(bytes[i + 1]), let lo = hex(bytes[i + 2])
			{
				out.append(hi << 4 | lo)
				i += 2
			} else {
				out.append(bytes[i])
			}
			i += 1
		}
		return String(decoding: out, as: UTF8.self)
	}

	/// JavaScript's `Number()` as far as a key needs it: `30.0` is 30, an empty value is 0, and
	/// anything fractional, negative or unreadable is refused.
	private static func wholeNumber(_ value: String?, _ fallback: UInt64) -> UInt64? {
		guard let value else { return fallback }
		let v = value.trimmingCharacters(in: .whitespacesAndNewlines)
		if v.isEmpty { return 0 }
		guard v.range(of: #"^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$"#, options: .regularExpression) != nil,
			let n = Double(v), n.isFinite, n >= 0
		else { return nil }
		return UInt64(exactly: n)
	}

	/// The names the `otpauth` library accepts, canonicalized: `sha-256`, `SHA2-256` and `sha256`
	/// are one algorithm. Nil for one it refuses, and for SHA-224 and SHA-3, which CryptoKit
	/// lacks: no code rather than a wrong one.
	private static func algorithm(_ name: String) -> String? {
		let upper = name.uppercased()
		if ["SHA1", "SHA-1", "SSL3-SHA1"].contains(upper) { return "SHA1" }
		let bits = ["SHA2-", "SHA-", "SHA"].first { upper.hasPrefix($0) }.map {
			String(upper.dropFirst($0.count))
		}
		guard let bits, ["256", "384", "512"].contains(bits) else { return nil }
		return "SHA" + bits
	}

	// RFC 4226 dynamic truncation: the 31-bit value a code is cut from.
	private static func truncate(secret: Data, counter: UInt64, algorithm: String) -> UInt32? {
		var be = counter.bigEndian
		let msg = withUnsafeBytes(of: &be) { Data($0) }
		let key = SymmetricKey(data: secret)
		let mac: Data
		switch algorithm {
		case "SHA256": mac = Data(HMAC<SHA256>.authenticationCode(for: msg, using: key))
		case "SHA384": mac = Data(HMAC<SHA384>.authenticationCode(for: msg, using: key))
		case "SHA512": mac = Data(HMAC<SHA512>.authenticationCode(for: msg, using: key))
		default: mac = Data(HMAC<Insecure.SHA1>.authenticationCode(for: msg, using: key))
		}
		guard let last = mac.last else { return nil }
		let offset = Int(last & 0x0f)
		guard mac.count >= offset + 4 else { return nil }
		return (UInt32(mac[offset] & 0x7f) << 24) | (UInt32(mac[offset + 1]) << 16)
			| (UInt32(mac[offset + 2]) << 8) | UInt32(mac[offset + 3])
	}

	private static func base32Decode(_ input: String) -> Data? {
		var clean = input
			.replacingOccurrences(of: "[\\s-]", with: "", options: .regularExpression)
			.uppercased()
		while clean.hasSuffix("=") { clean.removeLast() }
		if clean.isEmpty { return nil }
		let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")
		var buffer = 0
		var bitsLeft = 0
		var out = Data()
		for ch in clean {
			guard let v = alphabet.firstIndex(of: ch) else { return nil }
			buffer = (buffer << 5) | v
			bitsLeft += 5
			if bitsLeft >= 8 {
				bitsLeft -= 8
				out.append(UInt8((buffer >> bitsLeft) & 0xff))
			}
		}
		return out.isEmpty ? nil : out
	}
}
