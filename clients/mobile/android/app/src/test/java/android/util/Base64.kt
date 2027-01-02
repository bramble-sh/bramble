package android.util

import java.util.Base64 as JavaBase64

/** Stands in for Android's in host-JVM tests, where the real one throws "not mocked". */
object Base64 {
    const val DEFAULT = 0
    const val NO_PADDING = 1
    const val NO_WRAP = 2
    const val URL_SAFE = 8

    @JvmStatic
    fun decode(s: String, flags: Int): ByteArray =
        JavaBase64.getMimeDecoder().decode(if (flags and URL_SAFE != 0) s.replace('-', '+').replace('_', '/') else s)

    @JvmStatic
    fun encodeToString(bytes: ByteArray, flags: Int): String {
        require(flags and NO_WRAP != 0) { "wrapped output" }
        val encoder = if (flags and URL_SAFE != 0) JavaBase64.getUrlEncoder() else JavaBase64.getEncoder()
        return (if (flags and NO_PADDING != 0) encoder.withoutPadding() else encoder).encodeToString(bytes)
    }
}
