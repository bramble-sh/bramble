package app.bramble.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

// Host-JVM tests. Vectors match util/totp.test.ts, and the codes that file produces, which the
// desktop's totp.rs and iOS's TotpTests.swift pin too.
class TotpTest {

    private val seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"

    @Test
    fun bareSecretUsesRfcDefaults() {
        assertEquals("287082", Totp.generate(seed, 59_000L))
        assertEquals("081804", Totp.generate(seed, 1_111_111_109_000L))
    }

    @Test
    fun steamKeyYieldsSteamGuardCodes() {
        val key = "steam://$seed"
        assertEquals("PV9M4", Totp.generate(key, 59_000L))
        assertEquals("PY4YB", Totp.generate(key, 1_111_111_109_000L))
        assertEquals("VHHQY", Totp.generate(key, 1_234_567_890_000L))
        assertEquals("9N776", Totp.generate(key, 2_000_000_000_000L))
    }

    @Test
    fun steamKeyWithoutSecretIsRejected() {
        assertNull(Totp.generate("steam://", 59_000L))
        assertNull(Totp.generate("steam://not!base32", 59_000L))
    }

    private val times = longArrayOf(59, 1_111_111_109, 1_234_567_890, 2_000_000_000, 20_000_000_000)
    private val jbswy = listOf("996554", "071271", "742275", "890699", "752434")
    private val steamCodes = listOf("2YXGV", "CWDGV", "K8G5W", "HNCVQ", "M9WG3")
    private val sha512Key =
        "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA"

    private fun codes(key: String) = times.map { Totp.generate(key, it * 1000L) }

    // Produced by packages/core/src/util/totp.ts (parseTotp, then totpAt) at each of `times`.
    @Test
    fun matchesTheAppsOwnCodes() {
        val cases = listOf(
            "JBSWY3DPEHPK3PXP" to jbswy,
            "jbsw y3dp-ehpk 3pxp" to jbswy,
            "otpauth://totp/GitHub:octocat?secret=JBSWY3DPEHPK3PXP&issuer=GitHub" to jbswy,
            "otpauth://totp/?secret=JBSW%20Y3DP%20EHPK%203PXP&period=30.0" to jbswy,
            "otpauth://totp/X?secret=JBSW+Y3DP+EHPK+3PXP" to jbswy,
            "otpauth://totp/X?secret=$sha512Key&algorithm=sha-512&digits=8&period=60" to
                listOf("47562277", "64529471", "68546314", "76738871", "76050559"),
            "otpauth://totp/X?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA&algorithm=SHA256&digits=8" to
                listOf("46119246", "68084774", "91819424", "90698825", "77737706"),
            "otpauth://totp/X?SECRET=JBSWY3DPEHPK3PXP&Algorithm=SHA2-384&digits=10" to
                listOf("1124302495", "0713639456", "1930228093", "1186539320", "0154098039"),
            "otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&algorithm=SHA224&digits=7" to
                listOf("5984076", "1274389", "8026864", "2714828", "4392996"),
            "otpauth://totp/Steam:me?secret=JBSWY3DPEHPK3PXP&encoder=steam" to steamCodes,
            "otpauth://steam/me?secret=JBSWY3DPEHPK3PXP" to steamCodes,
            "JBSWY3DPEHPK3PXP====" to jbswy,
            // A repeated parameter takes its last value, whatever its case, as the app reads it.
            "otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=60&PERIOD=30" to jbswy,
            "otpauth://totp/X?secret=AAAA&digits=8&SECRET=JBSWY3DPEHPK3PXP&Digits=6" to jbswy,
        )
        for ((key, want) in cases) assertEquals(key, want, codes(key))
    }

    @Test
    fun refusesWhatTheAppRefuses() {
        for (key in listOf(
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
            "otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=30d",
            "otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=0x1p4",
            "otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&period=30&period=0.001",
            "otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&algorithm=MD5",
            "otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&algorithm=SHA3-256",
            "otpauth://totp/X?secret====",
            // A `?` inside the label leaves no `secret` parameter.
            "otpauth://totp/a?b?secret=JBSWY3DPEHPK3PXP",
        )) {
            assertEquals(key, listOf(null, null, null, null, null), codes(key))
        }
    }
}
