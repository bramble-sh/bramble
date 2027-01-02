package app.bramble.mobile

import uniffi.vault_crypto.totpCode

// A live one-time code from a stored key, for one-time-code autofill. The Rust core reads the key
// and makes the code (core-rust's totp.rs), so a code filled here is the one the app shows. Null
// for anything that isn't a TOTP key, so callers can skip it.
object Totp {
    fun generate(key: String?, nowMillis: Long): String? {
        if (key.isNullOrBlank()) return null
        return totpCode(key, maxOf(0L, nowMillis / 1000L).toULong())
    }
}
