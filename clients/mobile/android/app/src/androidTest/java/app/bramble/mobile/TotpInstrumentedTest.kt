package app.bramble.mobile

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * One-time codes on the device, through the real uniffi binding and the `.so`. The Rust tests run
 * every shared case (packages/core/src/util/totp.vectors.json); this proves the phone runs that code.
 */
@RunWith(AndroidJUnit4::class)
class TotpInstrumentedTest {

    // RFC 6238 Appendix B's seed, "12345678901234567890".
    private val seed = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"

    @Test
    fun makesTheCodeAtTheTimeGiven() {
        assertEquals("287082", Totp.generate(seed, 59_000L))
        assertEquals("081804", Totp.generate(seed, 1_111_111_109_999L))
        assertEquals("005924", Totp.generate("gezd gnbv gy3t qojq gezd gnbv gy3t qojq", 1_234_567_890_000L))
        assertEquals("a clock before 1970 is read as 1970", Totp.generate(seed, 0L), Totp.generate(seed, -59_000L))
    }

    @Test
    fun readsAUriAndRefusesWhatIsNotAKey() {
        val uri = "otpauth://totp/X?secret=JBSWY3DPEHPK3PXP&algorithm=SHA224&digits=8"
        assertEquals("65984076", Totp.generate(uri, 59_000L))
        assertNull(Totp.generate("not!base32!", 59_000L))
        assertNull(Totp.generate("otpauth://hotp/X?secret=JBSWY3DPEHPK3PXP&counter=1", 59_000L))
    }

    @Test
    fun aCodeOnlyFormIsFilledFromALoginWithAKey() {
        val login = AutofillLogin("a", "otto", "me@example.com", "pw", seed, listOf("otto.de"))
        assertTrue(Datasets.canFill(login, hasUsername = false, hasPassword = false, hasOtp = true, nowMillis = 59_000L))
    }
}
