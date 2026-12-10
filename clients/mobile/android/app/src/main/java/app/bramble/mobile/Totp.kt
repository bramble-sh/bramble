package app.bramble.mobile

import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

// Computes a live TOTP code from a stored key, for one-time-code autofill (parity with the
// iOS ProvidesOneTimeCodes path). Reads a key the way util/totp.ts and the desktop's totp.rs do,
// so a code filled here is the one the app shows: an `otpauth://totp/...` URI read loosely
// (#204), a Steam Guard key (`steam://`, `otpauth://steam/` or `encoder=steam`) or a bare base32
// secret; RFC 6238 defaults (SHA1, 6 digits, 30s). Only the code ever leaves here, never the
// seed. Returns null for HOTP / garbage / anything the app refuses, so callers can skip it.
object Totp {

    private const val STEAM_ALPHABET = "23456789BCDFGHJKMNPQRTVWXY"

    fun generate(key: String?, nowMillis: Long): String? {
        val raw = key?.trim()
        if (raw.isNullOrEmpty()) return null
        return try {
            val seconds = maxOf(0L, nowMillis / 1000L)
            if (raw.startsWith("steam://", ignoreCase = true)) {
                val secret = base32Decode(raw.substring("steam://".length)) ?: return null
                return steamCode(truncate(secret, seconds / 30L, "HmacSHA1"))
            }
            if (!raw.startsWith("otpauth://", ignoreCase = true)) {
                val secret = base32Decode(raw) ?: return null
                return digitsCode(truncate(secret, seconds / 30L, "HmacSHA1"), 6)
            }
            val rest = raw.substring("otpauth://".length).substringBefore('#')
            val kind = rest.substringBefore('?').substringBefore('/').lowercase()
            val params = queryParams(if ('?' in rest) rest.substringAfter('?') else "")
            val steam = kind == "steam" || params["encoder"].equals("steam", ignoreCase = true)
            if (kind != "totp" && !steam) return null // HOTP unsupported
            val secret = base32Decode(params["secret"] ?: return null) ?: return null
            if (steam) return steamCode(truncate(secret, seconds / 30L, "HmacSHA1"))
            val period = wholeNumber(params["period"], 30L)?.takeIf { it >= 1 } ?: return null
            // The dynamic truncation yields 31 bits, so more than 10 digits is meaningless.
            val digits = wholeNumber(params["digits"], 6L)?.takeIf { it in 1..10 } ?: return null
            val mac = macAlgorithm(params["algorithm"] ?: "SHA1") ?: return null
            digitsCode(truncate(secret, seconds / period, mac), digits.toInt())
        } catch (e: Exception) {
            null
        }
    }

    private fun digitsCode(binary: Int, digits: Int): String {
        val mod = Math.pow(10.0, digits.toDouble()).toLong()
        return (binary % mod).toString().padStart(digits, '0')
    }

    /** Query parameters by lowercased name, a later one winning, as `URLSearchParams` into a map. */
    private fun queryParams(query: String): Map<String, String> {
        val params = HashMap<String, String>()
        for (pair in query.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val name = if (eq < 0) pair else pair.substring(0, eq)
            params[formDecode(name).lowercase()] = if (eq < 0) "" else formDecode(pair.substring(eq + 1))
        }
        return params
    }

    /** `+` is a space, `%XX` a byte, and a `%` not followed by two hex digits stays as it is. */
    private fun formDecode(s: String): String {
        val bytes = s.toByteArray(Charsets.UTF_8)
        val out = java.io.ByteArrayOutputStream(bytes.size)
        var i = 0
        while (i < bytes.size) {
            val b = bytes[i]
            val hi = if (i + 2 < bytes.size) Character.digit(bytes[i + 1].toInt(), 16) else -1
            val lo = if (i + 2 < bytes.size) Character.digit(bytes[i + 2].toInt(), 16) else -1
            when {
                b == '+'.code.toByte() -> out.write(' '.code)
                b == '%'.code.toByte() && hi >= 0 && lo >= 0 -> {
                    out.write(hi shl 4 or lo)
                    i += 2
                }
                else -> out.write(b.toInt())
            }
            i++
        }
        return String(out.toByteArray(), Charsets.UTF_8)
    }

    private val DECIMAL = Regex("[+-]?(\\d+\\.?\\d*|\\.\\d+)([eE][+-]?\\d+)?")

    /** JavaScript's `Number()` as far as a key needs it: `30.0` is 30, an empty value is 0, and
     *  anything fractional, negative or unreadable is refused. */
    private fun wholeNumber(value: String?, default: Long): Long? {
        val v = (value ?: return default).trim()
        if (v.isEmpty()) return 0
        if (!DECIMAL.matches(v)) return null
        val n = v.toDouble()
        return if (n.isFinite() && n == Math.floor(n) && n >= 0 && n <= Long.MAX_VALUE.toDouble()) n.toLong() else null
    }

    private fun steamCode(binary: Int): String {
        var n = binary
        val out = StringBuilder()
        repeat(5) {
            out.append(STEAM_ALPHABET[n % STEAM_ALPHABET.length])
            n /= STEAM_ALPHABET.length
        }
        return out.toString()
    }

    /** The names the `otpauth` library accepts, canonicalized: `sha-256`, `SHA2-256` and `sha256`
     *  are one algorithm. Null for one it refuses, or SHA-3, which gets no code here. */
    private fun macAlgorithm(name: String): String? {
        val upper = name.uppercase()
        if (upper == "SHA1" || upper == "SHA-1" || upper == "SSL3-SHA1") return "HmacSHA1"
        val bits = upper.removePrefix("SHA2-").takeIf { it != upper }
            ?: upper.removePrefix("SHA-").takeIf { it != upper }
            ?: upper.removePrefix("SHA").takeIf { it != upper }
            ?: return null
        return if (bits in setOf("224", "256", "384", "512")) "HmacSHA$bits" else null
    }

    // RFC 4226 dynamic truncation: the 31-bit value a code is cut from.
    private fun truncate(secret: ByteArray, counter: Long, mac: String): Int {
        val msg = ByteArray(8)
        var c = counter
        for (i in 7 downTo 0) {
            msg[i] = (c and 0xff).toByte()
            c = c shr 8
        }
        val hmac = Mac.getInstance(mac).apply { init(SecretKeySpec(secret, mac)) }.doFinal(msg)
        val offset = hmac[hmac.size - 1].toInt() and 0x0f
        return ((hmac[offset].toInt() and 0x7f) shl 24) or
            ((hmac[offset + 1].toInt() and 0xff) shl 16) or
            ((hmac[offset + 2].toInt() and 0xff) shl 8) or
            (hmac[offset + 3].toInt() and 0xff)
    }

    private fun base32Decode(input: String): ByteArray? {
        val clean = input.replace("[\\s-]".toRegex(), "").trimEnd('=').uppercase()
        if (clean.isEmpty()) return null
        val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
        var buffer = 0
        var bitsLeft = 0
        val out = ArrayList<Byte>(clean.length * 5 / 8)
        for (ch in clean) {
            val v = alphabet.indexOf(ch)
            if (v < 0) return null
            buffer = (buffer shl 5) or v
            bitsLeft += 5
            if (bitsLeft >= 8) {
                bitsLeft -= 8
                out.add(((buffer shr bitsLeft) and 0xff).toByte())
            }
        }
        return out.toByteArray()
    }
}
