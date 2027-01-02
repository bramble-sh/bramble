package app.bramble.mobile

import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** A login linked to an app, on the app's own screens and on a website in it. Needs the real Uri and Intent. */
@RunWith(AndroidJUnit4::class)
class AppLinkInstrumentedTest {

    private val app = "com.example.shop"

    private fun login(vararg hosts: String, apps: List<String> = listOf(app)) =
        AutofillLogin("id", "Shop", "ama", "pw", null, hosts.toList(), apps)

    private fun matches(login: AutofillLogin, page: String?) = VaultReader.matches(login, emptyList(), app, emptySet(), page)

    private fun link(login: AutofillLogin, page: String?) = VaultReader.linkToOffer(login, emptyList(), app, emptySet(), page)

    @Test
    fun onAWebsiteInTheAppALoginMustBeTheWebsitesToo() {
        assertTrue(matches(login(), null))
        assertFalse(matches(login(), "other.example"))
        assertFalse(matches(login("shop.example"), "other.example"))
        assertTrue(matches(login("shop.example"), "login.shop.example"))
        assertFalse("the app's word for the website is not enough", matches(login("shop.example", apps = emptyList()), "shop.example"))
        assertFalse("a stored host with a trailing dot", matches(login("shop.example."), ""))
    }

    @Test
    fun fillAndSaveAddsWhateverIsMissing() {
        assertEquals(VaultReader.Link.CALLER, link(login("shop.example", apps = emptyList()), "shop.example"))
        assertEquals(VaultReader.Link.PAGE_IN_APP, link(login(), "shop.example"))
        assertNull(link(login("shop.example"), "shop.example"))
        assertNull(link(login(), null))
        assertNull(link(login(), ""))
    }

    @Test
    fun anAppCannotAddAnExtraSentAsNull() {
        val sent = Intent().putExtra(AutofillUnlockActivity.EXTRA_MATCH_PACKAGE, null as String?)
        sent.fillIn(Intent().putExtra(AutofillUnlockActivity.EXTRA_MATCH_PACKAGE, "com.example.bank"), 0)
        assertNull(sent.getStringExtra(AutofillUnlockActivity.EXTRA_MATCH_PACKAGE))
    }
}
