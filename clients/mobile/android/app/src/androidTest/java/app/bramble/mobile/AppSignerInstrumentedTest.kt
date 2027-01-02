package app.bramble.mobile

import android.content.pm.PackageManager
import android.content.pm.SigningInfo
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.filters.SdkSuppress
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Linking a login to an app by its signing certificate, on apps already on the phone. */
@RunWith(AndroidJUnit4::class)
@SdkSuppress(minSdkVersion = Build.VERSION_CODES.P)
class AppSignerInstrumentedTest {

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val pm = context.packageManager

    private fun linked(uri: String) = AutofillLogin(
        "id", "Shop", "ama", "pw", null, emptyList(),
        VaultReader.appIdsOf(listOf(uri)), VaultReader.appCertHashesOf(listOf(uri)),
    )

    @Test
    fun aLinkMatchesTheAppItWasMadeFor() {
        val pkg = "com.android.settings"
        val certs = TrustedBrowsers.signingCertHashes(pm, pkg)
        val login = linked(VaultReader.appUri(pkg, certs))
        assertEquals(certs.first(), login.appCertHashes[pkg]?.single())
        assertTrue(VaultReader.matchesApp(login, pkg, certs))
        assertFalse(VaultReader.matchesApp(login, pkg, TrustedBrowsers.signingCertHashes(pm, context.packageName)))
        assertTrue(VaultReader.matchesApp(linked("androidapp://$pkg"), pkg, certs))
    }

    @Test
    fun anAppThatChangedItsKeyIsLinkedByItsFirst() {
        val app = pm.getInstalledPackages(PackageManager.GET_SIGNING_CERTIFICATES)
            .firstOrNull { it.signingInfo?.hasPastSigningCertificates() == true }
        assumeTrue("no app here has changed its signing key", app != null)
        val signing = app!!.signingInfo as SigningInfo
        val current = TrustedBrowsers.facetCertHash(signing.apkContentsSigners.single().toByteArray())
        val first = TrustedBrowsers.facetCertHash(signing.signingCertificateHistory.first().toByteArray())
        assertFalse(first == current)

        val certs = TrustedBrowsers.signingCertHashes(pm, app.packageName)
        assertTrue(current in certs)
        // What a phone that keeps the app under its first key saves, and what this one does.
        assertEquals("android://$first@${app.packageName}", VaultReader.appUri(app.packageName, certs))
        assertTrue(VaultReader.matchesApp(linked("android://$first@${app.packageName}"), app.packageName, certs))
        assertTrue(VaultReader.matchesApp(linked("android://$current@${app.packageName}"), app.packageName, certs))
    }
}
