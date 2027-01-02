package app.bramble.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class KeepUnlockedStoreTest {
    @Test
    fun aVaultGoesByItsOwnTimeoutThenTheDevicesThenFifteenMinutes() {
        assertEquals(5, KeepUnlockedStore.autoLockMinutes("5", "60"))
        // "Never" and "Immediately" are answers, not absences.
        assertEquals(0, KeepUnlockedStore.autoLockMinutes("0", "60"))
        assertEquals(-1, KeepUnlockedStore.autoLockMinutes("-1", "60"))
        assertEquals(60, KeepUnlockedStore.autoLockMinutes(null, "60"))
        assertEquals(15, KeepUnlockedStore.autoLockMinutes(null, null))
        assertEquals(60, KeepUnlockedStore.autoLockMinutes("null", "60"))
    }

    @Test
    fun aUseMovesTheTimeOfALiveSessionAndNothingElse() {
        assertEquals("5000|7|iv|ct", KeepUnlockedStore.slid("1000|7|iv|ct", 5000, 4000))
        assertEquals("5000|7|iv|ct", KeepUnlockedStore.slid("1000|7|iv|ct", 5000, null))
        assertNull(KeepUnlockedStore.slid("1000|7|iv|ct", 5001, 4000))
        assertNull(KeepUnlockedStore.slid("", 5000, null))
        assertNull(KeepUnlockedStore.slid("x|7|iv|ct", 5000, null))
    }

    @Test
    fun aSessionEndsWithItsWindowOrWhenThePhoneRestarts() {
        assertEquals(Slot(1000, "iv", "ct"), KeepUnlockedStore.live("1000|7|iv|ct", 5000, 4000, 7))
        assertNull(KeepUnlockedStore.live("1000|7|iv|ct", 5001, 4000, 7))
        // With no timeout, only the restart ends it.
        assertEquals(Slot(1000, "iv", "ct"), KeepUnlockedStore.live("1000|7|iv|ct", Long.MAX_VALUE, null, 7))
        assertNull(KeepUnlockedStore.live("1000|7|iv|ct", 5000, null, 8))
        // Kept by a version that didn't note the start.
        assertNull(KeepUnlockedStore.live("1000|iv|ct", 5000, null, 7))
        assertNull(KeepUnlockedStore.live("", 5000, null, 7))
    }
}
