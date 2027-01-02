package app.bramble.mobile

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Which logins a page is offered, through the Rust core. Its own tests (host_match.rs) have the rules. */
@RunWith(AndroidJUnit4::class)
class HostMatchInstrumentedTest {

    private fun login(vararg hosts: String, rules: List<String?> = emptyList(), mode: String? = null, apps: List<String> = emptyList()) =
        AutofillLogin(hosts.first(), "", "ama", "pw", null, hosts.toList(), apps, subdomainMatch = mode, hostRules = rules)

    private fun offered(page: String, vararg logins: AutofillLogin) =
        VaultReader.offered(logins.toList(), listOf(page), "com.example.shop").map { it.id }

    @Test
    fun aPageIsOfferedItsSitesLoginsClosestFirst() {
        val logins = arrayOf(
            login("other.example.com"), login("example.org"), login("a.stats.example.com"),
            login("example.com"), login("www.stats.example.com"), login("unrelated.org", apps = listOf("com.example.shop")),
        )
        assertEquals(
            listOf("www.stats.example.com", "unrelated.org", "example.com", "a.stats.example.com", "other.example.com"),
            offered("stats.example.com", *logins),
        )
    }

    @Test
    fun aSharedHostsTenantsAreSeparateSites() {
        assertEquals(emptyList<String>(), offered("bob.github.io", login("alice.github.io"), login("github.io")))
    }

    @Test
    fun aLoginsOwnRulesNarrowIt() {
        val page = listOf("admin.example.com")
        assertFalse(VaultReader.matches(login("example.com", "admin.example.com", rules = listOf(null, "never")), page))
        assertFalse(VaultReader.matches(login("example.com", rules = listOf("host")), page))
        assertFalse(VaultReader.matches(login("example.com", mode = "exact"), page))
        assertTrue(VaultReader.matches(login("example.com", rules = listOf("subdomain"), mode = "exact"), page))
        assertFalse(VaultReader.matches(login("admin.example.com", rules = listOf("extensionOnly")), page))
    }
}
