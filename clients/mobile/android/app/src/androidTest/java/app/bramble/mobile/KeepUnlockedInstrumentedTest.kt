package app.bramble.mobile

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** The autofill screens' sessions against the real Keystore: what starts one, and what only restarts its
 * window. */
@RunWith(AndroidJUnit4::class)
class KeepUnlockedInstrumentedTest {

    private val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
    private val vault = "keep-unlocked-test"
    private val prefs = context.getSharedPreferences(BrambleAutofill.SESSION_PREFS, Context.MODE_PRIVATE)

    private val settings = context.getSharedPreferences(BrambleAutofill.CAPACITOR_PREFS, Context.MODE_PRIVATE)
    private val timeout = "${BrambleAutofill.PREF_AUTOLOCK_MINUTES}:$vault"

    private fun vek() = KeepUnlockedStore.load(context, vault)?.vekB64

    /** The vault's own timeout, whatever the device's is. */
    @Before
    fun setUp() {
        clean()
        settings.edit().putString(timeout, "15").commit()
    }

    @After
    fun clean() {
        KeepUnlockedStore.lock(vault)
        prefs.edit().clear().commit()
        settings.edit().remove(timeout).commit()
    }

    @Test
    fun aUseRestartsALiveSessionsWindow() {
        KeepUnlockedStore.start(context, "VEK", vault)
        assertEquals("VEK", vek())
        val (at, sealed) = prefs.getString("session:$vault", null)!!.split("|", limit = 2)
        prefs.edit().putString("session:$vault", "${at.toLong() - 60_000}|$sealed").commit()
        KeepUnlockedStore.slide(context, vault)
        assertEquals("VEK", vek())
        assert(KeepUnlockedStore.load(context, vault)!!.at >= at.toLong())
    }

    @Test
    fun aUseAfterTheAppLockedStartsNoSession() {
        KeepUnlockedStore.start(context, "VEK", vault)
        assertEquals("VEK", vek())
        KeepUnlockedStore.lock(vault)
        KeepUnlockedStore.slide(context, vault)
        assertNull(vek())
        // Nor once a later unlock has made the vault a key again.
        KeepUnlockedStore.saveCeremony(context, "VEK", vault)
        assertEquals("VEK", KeepUnlockedStore.loadCeremony(context, vault))
        KeepUnlockedStore.slide(context, vault)
        assertNull(vek())
    }

    @Test
    fun aUseWithNoSessionStartsNone() {
        KeepUnlockedStore.slide(context, vault)
        assertNull(vek())
        assertEquals(emptySet<String>(), prefs.all.keys)
    }

    @Test
    fun anImmediateTimeoutKeepsNoSession() {
        KeepUnlockedStore.start(context, "VEK", vault)
        settings.edit().putString(timeout, "-1").commit()
        KeepUnlockedStore.slide(context, vault)
        assertNull(vek())
        KeepUnlockedStore.start(context, "VEK", vault)
        settings.edit().putString(timeout, "0").commit()
        assertNull(vek())
    }

    @Test
    fun aSessionWithNoTimeoutEndsWhenThePhoneRestarts() {
        settings.edit().putString(timeout, "0").commit()
        KeepUnlockedStore.start(context, "VEK", vault)
        assertEquals("VEK", vek())
        // As kept in the start of the phone before this one.
        val (at, boot, sealed) = prefs.getString("session:$vault", null)!!.split("|", limit = 3)
        prefs.edit().putString("session:$vault", "$at|${boot.toInt() - 1}|$sealed").commit()
        assertNull(vek())
        assertEquals(emptySet<String>(), prefs.all.keys)
    }

    @Test
    fun anUnlockIsHandedOnOnlyUntilTheNextRequest() {
        KeepUnlockedStore.saveCeremony(context, "VEK", vault)
        assertEquals("VEK", KeepUnlockedStore.loadCeremony(context, vault))
        KeepUnlockedStore.clearCeremonies(context)
        assertNull(KeepUnlockedStore.loadCeremony(context, vault))
    }
}
