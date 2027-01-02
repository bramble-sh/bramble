package app.bramble.mobile

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OwnSwitchTest {
    // The same rule as ownSwitch in own-switches.ts.
    @Test
    fun aVaultGoesByItsOwnThenTheDevicesFromBeforeThenOff() {
        assertTrue(BrambleAutofill.ownSwitch("true", "false"))
        assertFalse(BrambleAutofill.ownSwitch("false", "true"))
        assertTrue(BrambleAutofill.ownSwitch(null, "true"))
        assertFalse(BrambleAutofill.ownSwitch(null, null))
        assertFalse(BrambleAutofill.ownSwitch("\"yes\"", "\"yes\""))
    }
}
