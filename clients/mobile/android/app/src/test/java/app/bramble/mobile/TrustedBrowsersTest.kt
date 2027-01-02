package app.bramble.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// Host-JVM tests for the pure autofill-authorization logic. The part that needs a real
// PackageManager (TrustedBrowsers.isTrustedBrowser resolving a caller's signing certificate) is
// covered on-device; here we lock down the security-critical pure logic:
//  - a non-browser / spoofed-webDomain caller gets NO host-based match (empty requestedHosts),
//  - a web host is never derived from the package name (the reverse-DNS guess is gone),
//  - cert fingerprints are formatted/sized exactly like the allow-list expects.
class TrustedBrowsersTest {

    // usernameIds/passwordIds/otpIds infer to List<AutofillId>; emptyList() never instantiates
    // the framework type, so this constructs cleanly on the host JVM.
    private fun parsed(pkg: String?, webDomains: List<String>, origin: WebOrigin? = webDomains.firstOrNull()?.let { WebOrigin("https", it) }) =
        ParsedStructure(
            packageName = pkg,
            webDomains = webDomains,
            origin = origin,
            usernameIds = emptyList(),
            passwordIds = emptyList(),
            otpIds = emptyList(),
            username = null,
            password = null,
        )

    @Test
    fun untrustedCallerGetsNoHostsEvenWithSpoofedWebDomain() {
        // A malicious app sets webDomain = "paypal.com"; not a verified browser -> no auto-match.
        val hosts = parsed("com.evil.app", listOf("paypal.com")).requestedHosts(isTrustedBrowser = false)
        assertTrue("an untrusted caller must get no host-based match", hosts.isEmpty())
    }

    @Test
    fun packageNameIsNeverTurnedIntoAWebHost() {
        // com.paypal.evil must NOT resolve to paypal.com (the old reverse-DNS guess is removed),
        // whether or not it is (wrongly) treated as a browser -- it carries no webDomain.
        assertTrue(parsed("com.paypal.evil", emptyList()).requestedHosts(isTrustedBrowser = false).isEmpty())
        assertTrue(parsed("com.paypal.evil", emptyList()).requestedHosts(isTrustedBrowser = true).isEmpty())
    }

    @Test
    fun certFingerprintIsUppercaseColonHex() {
        // SHA-256("test"), formatted the way the allow-list stores signing-cert fingerprints.
        val expected =
            "9F:86:D0:81:88:4C:7D:65:9A:2F:EA:A0:C5:5A:D0:15:A3:BF:4F:1B:2B:0B:82:2C:D1:5D:6C:15:B0:F0:0A:08"
        assertEquals(expected, TrustedBrowsers.certFingerprint("test".toByteArray()))
    }

    @Test
    fun allowlistJsonIncludesEveryBrowserAndFingerprint() {
        // The passkey provider feeds this to CallingAppInfo.getOrigin(); it must carry every
        // package + fingerprint in the GPM privileged-apps shape. (getOrigin parses it on-device.)
        val json = TrustedBrowsers.allowlistJson()
        assertTrue(json.startsWith("{\"apps\":["))
        assertTrue(json.contains("\"cert_fingerprint_sha256\""))
        for ((pkg, fingerprints) in TrustedBrowsers.BROWSERS + TrustedBrowsers.PASSKEY_RELAYS) {
            assertTrue("missing $pkg", json.contains("\"package_name\":\"$pkg\""))
            for (fp in fingerprints) assertTrue("missing fingerprint $fp for $pkg", json.contains(fp))
        }
    }

    @Test
    fun playServicesVouchesForPasskeyOriginsButNeverForAutofill() {
        // A passkey QR code scanned from another device reaches us through Play Services; without
        // it, create fails and sign-in finds nothing. It is no browser, so autofill must not
        // believe its webDomain.
        val gms = "com.google.android.gms"
        assertEquals(4, TrustedBrowsers.PASSKEY_RELAYS[gms]?.size)
        assertTrue(TrustedBrowsers.allowlistJson().contains("\"package_name\":\"$gms\""))
        assertFalse(TrustedBrowsers.BROWSERS.containsKey(gms))
    }

    @Test
    fun samsungInternetIsPinnedToItsGpmReleaseKey() {
        // #70: the GPM list's release key only; its userdebug key stays out.
        val release =
            "34:DF:0E:7A:9F:1C:F1:89:2E:45:C0:56:B4:97:3C:D8:1C:CF:14:8A:40:50:D1:1A:EA:4A:C5:A6:5F:90:0A:42"
        for (pkg in listOf("com.sec.android.app.sbrowser", "com.sec.android.app.sbrowser.beta")) {
            assertEquals("$pkg fingerprints", setOf(release), TrustedBrowsers.BROWSERS[pkg])
        }
    }

    @Test
    fun edgePreviewChannelsShareTheStableKey() {
        // Edge Canary users got no site match (only "Show all logins"): GPM signs every channel alike.
        val stable = TrustedBrowsers.BROWSERS["com.microsoft.emmx"]
        for (channel in listOf("beta", "dev", "canary")) {
            assertEquals("com.microsoft.emmx.$channel", stable, TrustedBrowsers.BROWSERS["com.microsoft.emmx.$channel"])
        }
    }

    @Test
    fun waterfoxTrustsBothItsStoreAndGithubKeys() {
        // #202: GPM's key and the GitHub release APK's key differ, and users install from either.
        val gpm = "29:39:99:7A:2D:8F:07:30:3C:EB:37:AD:68:10:AF:EF:0B:DA:71:0B:E2:11:64:76:E3:52:5A:73:79:EC:2E:1A"
        val github = "F0:91:CA:39:98:B4:9E:15:9D:23:EE:95:58:69:99:C7:5D:0B:70:23:FC:F9:C5:41:92:A8:13:00:AC:16:6E:17"
        assertEquals(setOf(gpm, github), TrustedBrowsers.BROWSERS["net.waterfox.android.release"])
    }

    @Test
    fun firefoxBetaSharesFirefoxsKey() {
        // #316: Beta matched no site. Mozilla signs it with Firefox's release key (163.0b6's APK).
        assertEquals(
            TrustedBrowsers.BROWSERS["org.mozilla.firefox"],
            TrustedBrowsers.BROWSERS["org.mozilla.firefox_beta"],
        )
    }

    @Test
    fun firefoxNightlyIsPinnedToItsOwnKey() {
        // #433: Nightly isn't signed with Firefox's release key. GPM's key, read from 164.0a1's APK too.
        assertEquals(
            setOf("50:04:77:90:88:E7:F9:88:D5:BC:5C:C5:F8:79:8F:EB:F4:F8:CD:08:4A:1B:2A:46:EF:D4:C8:EE:4A:EA:F2:11"),
            TrustedBrowsers.BROWSERS["org.mozilla.fenix"],
        )
    }

    @Test
    fun titaniumIsPinnedToItsKey() {
        // #430: passkeys listed nothing in it. GPM's key, read from the 159.0.8154.112 APK too.
        assertEquals(
            setOf("09:55:40:49:4D:53:F4:8C:A0:51:BC:86:C3:92:C4:6E:DB:29:72:5D:A5:59:2B:D8:AF:3C:3D:02:7B:31:66:BB"),
            TrustedBrowsers.BROWSERS["io.github.jqssun.helium"],
        )
    }

    @Test
    fun previewChannelsShareTheirStableKey() {
        for ((channel, stable) in listOf(
            "com.brave.browser_beta" to "com.brave.browser",
            "com.brave.browser_nightly" to "com.brave.browser",
            "com.opera.browser.beta" to "com.opera.browser",
            "com.opera.mini.native.beta" to "com.opera.mini.native",
            "org.mozilla.focus.beta" to "org.mozilla.focus",
            "org.mozilla.focus.nightly" to "org.mozilla.focus",
            "org.mozilla.klar" to "org.mozilla.focus",
        )) {
            assertTrue("$stable missing", TrustedBrowsers.BROWSERS.containsKey(stable))
            assertEquals(channel, TrustedBrowsers.BROWSERS[stable], TrustedBrowsers.BROWSERS[channel])
        }
    }

    @Test
    fun gpmEntriesThatAreNoBrowserOrADebugBuildStayOut() {
        // GPM trusts these for passkey origins. Here BROWSERS also decides whose webDomain autofill
        // believes, and com.android.browser names no vendor.
        for (pkg in listOf(
            "com.android.browser", "com.citrix.Receiver", "com.microsoft.rdc.androidx", "com.oplus.credential",
            "com.fido.fido2client", "com.google.android.apps.chrome", "org.chromium.chrome", "org.mozilla.fenix.debug",
            "com.duckduckgo.mobile.android.debug", "com.microsoft.emmx.local", "io.island.IslandDev",
        )) {
            assertFalse("$pkg must not be trusted", TrustedBrowsers.BROWSERS.containsKey(pkg))
        }
        // Keys GPM marks userdebug: Edge's, Silk's, Comet's, Quetta's, Island's and Firefox's test builds.
        val debugKeys = listOf("32:A2:FC:74", "7C:AC:39:19", "68:75:3A:54", "F1:38:00:4F", "6C:65:BD:B0", "BD:AE:82:02")
        for ((pkg, fingerprints) in TrustedBrowsers.BROWSERS) {
            for (key in debugKeys) assertTrue("$pkg trusts a debug key", fingerprints.none { it.startsWith(key) })
        }
    }

    @Test
    fun communityPrivacyBrowsersAreTrusted() {
        // Browsers missing from GPM, so they stay manual entries; IronFox Nightly shares IronFox's key.
        for (pkg in listOf(
            "org.ironfoxoss.ironfox.nightly", "org.cromite.cromite", "org.calyxos.chromium", "com.iode.firefox",
            "io.github.forkmaintainers.iceraven", "eu.weblibre.gecko", "eu.weblibre.gecko.alpha",
        )) {
            assertTrue("$pkg missing", TrustedBrowsers.BROWSERS.containsKey(pkg))
        }
        assertEquals(
            TrustedBrowsers.BROWSERS["org.ironfoxoss.ironfox"],
            TrustedBrowsers.BROWSERS["org.ironfoxoss.ironfox.nightly"],
        )
        assertEquals(2, TrustedBrowsers.BROWSERS["eu.weblibre.gecko"]?.size)
    }

    @Test
    fun allowlistFingerprintsAreWellFormed() {
        // Catch a typo'd fingerprint (wrong length / bad chars) that would silently break a browser.
        val fingerprint = Regex("^([0-9A-F]{2}:){31}[0-9A-F]{2}$")
        assertTrue("the allow-list must not be empty", TrustedBrowsers.BROWSERS.isNotEmpty())
        for ((pkg, fingerprints) in TrustedBrowsers.BROWSERS + TrustedBrowsers.PASSKEY_RELAYS) {
            assertFalse("$pkg has no fingerprints", fingerprints.isEmpty())
            for (fp in fingerprints) {
                assertTrue("$pkg fingerprint malformed: $fp", fingerprint.matches(fp))
            }
        }
    }
}
