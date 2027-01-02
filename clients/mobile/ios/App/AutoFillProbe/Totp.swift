import Foundation

// A live one-time code from a stored key, for one-time-code AutoFill (ProvidesOneTimeCodes). The
// Rust core reads the key and makes the code (core-rust's totp.rs), so a code filled here is the one
// the app shows. Nil for anything that isn't a TOTP key, so callers can skip the entry.
enum Totp {
	static func generate(_ key: String?, now: Date = Date()) -> String? {
		guard let key else { return nil }
		// UInt64 traps on a clock it can't hold.
		let time = now.timeIntervalSince1970
		guard time.isFinite, time < 1e15 else { return nil }
		return totpCode(key: key, unixSecs: UInt64(max(0, time)))
	}
}
