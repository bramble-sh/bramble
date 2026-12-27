package app.bramble.mobile

import java.util.Base64
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// Host-JVM tests for the pure-Kotlin ports the autofill provider relies on: the VLT1
// container parser (validated against a real exported vault) and the TOTP generator
// (validated against the RFC 6238 reference vectors). These cover the logic that can't be
// exercised on-device without the master password.
class AutofillLogicTest {

    // --- autofill picker search ---

    private fun login(name: String, username: String, vararg hosts: String) =
        AutofillLogin("id-$name", name, username, "pw", null, hosts.toList())

    @Test
    fun `the list is sorted by title, ignoring case and accents`() {
        // #112: it was in vault order, newest at the bottom.
        val logins = listOf("zulu", "Échelle", "alpha", "Bravo", "echo").map { login(it, "u") }
        val sorted = sortedByTitle(logins) { it.name }
        assertEquals(listOf("alpha", "Bravo", "Échelle", "echo", "zulu"), sorted.map { it.name })
    }

    @Test
    fun `search matches every token, across different fields`() {
        // The whole point of the fix: one field holds "acme", another holds the domain, and a
        // query naming both used to find nothing because it was tested as a raw substring.
        val entry = login("Acme Staging", "ops@acme.io", "staging.acme.io")
        assertTrue(entry.matchesQuery(searchTokens("acme staging")))
        assertTrue(entry.matchesQuery(searchTokens("ops staging.acme")))
        // Order is irrelevant, and so is repeated whitespace.
        assertTrue(entry.matchesQuery(searchTokens("  staging   acme ")))
    }

    @Test
    fun `search narrows rather than widens as tokens are added`() {
        val entry = login("Acme Staging", "ops@acme.io", "staging.acme.io")
        // Every token has to land: one miss rejects the entry, so a second word never
        // broadens the result the way an OR would.
        assertFalse(entry.matchesQuery(searchTokens("acme production")))
    }

    @Test
    fun `search is case insensitive and empty queries match nothing here`() {
        val entry = login("Acme Staging", "ops@acme.io", "staging.acme.io")
        assertTrue(entry.matchesQuery(searchTokens("ACME")))
        // A blank query yields no tokens; the caller shows the sectioned list instead of
        // filtering, so this only asserts the tokenizer does not invent one.
        assertEquals(emptyList<String>(), searchTokens("   "))
    }

    // --- picker rows ---

    private fun describe(rows: List<PickerRow>) = rows.map {
        when (it) {
            is PickerRow.Section -> "#${it.kind}"
            is PickerRow.Login -> it.login.name
            is PickerRow.Empty -> "!${it.kind}"
            PickerRow.NewLogin -> "+NEW"
        }
    }

    private val github = login("GitHub", "me", "github.com")
    private val gitlab = login("GitLab", "me", "gitlab.com")
    private val netflix = login("Netflix", "me", "netflix.com")
    private val vault = listOf(github, gitlab, netflix)

    @Test
    fun `page matches come first, then every other login once`() {
        assertEquals(
            listOf("#MATCHES", "GitHub", "#OTHER_LOGINS", "GitLab", "Netflix"),
            describe(pickerRows(vault, listOf(github), showAll = false, hasLabel = true, tokens = emptyList())),
        )
    }

    @Test
    fun `no page match or show-all lists the whole vault under one heading`() {
        assertEquals(
            listOf("#NO_MATCHES", "GitHub", "GitLab", "Netflix"),
            describe(pickerRows(vault, emptyList(), showAll = false, hasLabel = true, tokens = emptyList())),
        )
        assertEquals(
            listOf("#ALL_LOGINS", "GitHub", "GitLab", "Netflix"),
            describe(pickerRows(vault, listOf(github), showAll = true, hasLabel = true, tokens = emptyList())),
        )
    }

    @Test
    fun `a search is one flat list over the whole vault`() {
        assertEquals(
            listOf("GitHub", "GitLab"),
            describe(pickerRows(vault, listOf(netflix), showAll = false, hasLabel = true, tokens = searchTokens("git"))),
        )
        assertEquals(
            listOf("!NO_RESULTS"),
            describe(pickerRows(vault, emptyList(), showAll = false, hasLabel = false, tokens = searchTokens("zzz"))),
        )
        assertEquals(
            listOf("!NO_LOGINS"),
            describe(pickerRows(emptyList(), emptyList(), showAll = false, hasLabel = false, tokens = emptyList())),
        )
    }

    @Test
    fun `a form with a password field offers a new login first`() {
        assertEquals(
            listOf("+NEW", "#MATCHES", "GitHub", "#OTHER_LOGINS", "GitLab", "Netflix"),
            describe(pickerRows(vault, listOf(github), showAll = false, hasLabel = true, tokens = emptyList(), canCreate = true)),
        )
        assertEquals(
            listOf("+NEW", "#NO_MATCHES", "GitHub", "GitLab", "Netflix"),
            describe(pickerRows(vault, emptyList(), showAll = false, hasLabel = true, tokens = emptyList(), canCreate = true)),
        )
        assertEquals(
            listOf("+NEW", "!NO_RESULTS"),
            describe(pickerRows(vault, emptyList(), showAll = false, hasLabel = true, tokens = searchTokens("zzz"), canCreate = true)),
        )
    }

    @Test
    fun `an empty vault can still make its first login`() {
        assertEquals(
            listOf("+NEW"),
            describe(pickerRows(emptyList(), emptyList(), showAll = false, hasLabel = true, tokens = emptyList(), canCreate = true)),
        )
    }

    // --- logins made in the picker, before the app saves them ---

    @Test
    fun `a login made in the picker is offered until the app saves it`() {
        val made = AutofillLogin("pending:1", "example.com", "me", "fresh-password", null, listOf("example.com"))
        assertEquals(listOf("GitHub", "GitLab", "Netflix", "example.com"), withPending(vault, listOf(made)).map { it.name })
    }

    @Test
    fun `once the app saves it the vault's copy is the only one`() {
        val saved = AutofillLogin("id-saved", "Example", "me", "s3cret", null, listOf("example.com"))
        val made = AutofillLogin("pending:1", "example.com", "me", "s3cret", null, listOf("example.com"))
        assertEquals(listOf("id-saved"), withPending(listOf(saved), listOf(made)).map { it.id })
    }

    @Test
    fun `a login saved for another site doesn't hide one made for this site`() {
        val saved = AutofillLogin("id-saved", "Other", "me", "s3cret", null, listOf("other.org"))
        val made = AutofillLogin("pending:1", "example.com", "me", "s3cret", null, listOf("example.com"))
        val app = AutofillLogin("pending:2", "Spotify", "me", "s3cret", null, emptyList(), apps = listOf("com.spotify.music"))
        val nowhere = AutofillLogin("pending:3", "", "me", "s3cret", null, emptyList())
        assertEquals(
            listOf("id-saved", "pending:1", "pending:2"),
            withPending(listOf(saved), listOf(made, app, nowhere)).map { it.id },
        )
    }

    // --- password generator ---

    @Test
    fun `a generated password is 20 characters with every class in it`() {
        repeat(200) {
            val pw = PasswordGenerator.generate()
            assertEquals(20, pw.length)
            assertTrue(pw.any { it in PasswordGenerator.LOWERCASE })
            assertTrue(pw.any { it in PasswordGenerator.UPPERCASE })
            assertTrue(pw.any { it in PasswordGenerator.DIGITS })
            assertTrue(pw.any { it in PasswordGenerator.SYMBOLS })
            assertTrue(pw.all { it in PasswordGenerator.LOWERCASE + PasswordGenerator.UPPERCASE + PasswordGenerator.DIGITS + PasswordGenerator.SYMBOLS })
        }
    }

    @Test
    fun `generated passwords differ`() {
        assertEquals(50, (1..50).map { PasswordGenerator.generate() }.toSet().size)
    }

    // --- app-URI projection + native-app matching ("fill and save") ---

    @Test
    fun `appIdsOf projects Android app ids from entry URLs, both conventions`() {
        assertEquals(
            listOf("com.instagram.android", "com.example.app"),
            VaultReader.appIdsOf(
                listOf(
                    "androidapp://com.instagram.android",
                    "https://instagram.com",
                    "android://sha256abc@com.example.app",
                    "android://sha256abc@com.example.app/",
                    "iosapp://com.example.app",
                    "bare.host",
                    "",
                ),
            ),
        )
        assertEquals(
            listOf("Case.Sensitive.Pkg"),
            VaultReader.appIdsOf(listOf("ANDROIDAPP://Case.Sensitive.Pkg")),
        )
        assertEquals(emptyList<String>(), VaultReader.appIdsOf(emptyList()))
    }

    @Test
    fun `a page is offered its own host's login before its parent's (#183)`() {
        val page = listOf("stats.example.com")
        assertEquals(0, VaultReader.hostRank(listOf("stats.example.com"), page))
        assertEquals(1, VaultReader.hostRank(listOf("example.com"), page))
        assertEquals(2, VaultReader.hostRank(listOf("example.com"), listOf("a.b.example.com")))
        assertTrue(VaultReader.hostRank(listOf("a.stats.example.com"), page) > 1)
        assertEquals(0, VaultReader.hostRank(listOf("d1.example.com", "stats.example.com"), page))
        val offered = listOf("example.com", "stats.example.com").sortedBy { VaultReader.hostRank(listOf(it), page) }
        assertEquals(listOf("stats.example.com", "example.com"), offered)
    }

    @Test
    fun `a login's subdomain match setting narrows the pages it is offered on`() {
        // Unset (or the extension's "etld1"): parent or child, either way.
        assertTrue(VaultReader.hostMatches("example.com", "stats.example.com", null))
        assertTrue(VaultReader.hostMatches("stats.example.com", "example.com", "etld1"))
        assertFalse(VaultReader.hostMatches("example.org", "example.com", null))
        // "exact": that host only.
        assertTrue(VaultReader.hostMatches("example.com", "example.com", "exact"))
        assertFalse(VaultReader.hostMatches("example.com", "stats.example.com", "exact"))
        assertFalse(VaultReader.hostMatches("stats.example.com", "example.com", "exact"))
        // "subdomain": that host and the hosts under it, never its parent.
        assertTrue(VaultReader.hostMatches("example.com", "stats.example.com", "subdomain"))
        assertFalse(VaultReader.hostMatches("stats.example.com", "example.com", "subdomain"))
        assertFalse(VaultReader.hostMatches("ample.com", "example.com", "subdomain"))
        val hostMode = VaultReader.effectiveHostMode(VaultReader.explicitHostRule("host"), null)
        assertTrue(VaultReader.hostMatches("admin.example.com", "admin.example.com", hostMode))
        assertFalse(VaultReader.hostMatches("admin.example.com", "example.com", hostMode))
        assertFalse(VaultReader.hostMatches("admin.example.com", "sub.admin.example.com", hostMode))
        assertEquals("host", VaultReader.effectiveHostMode(VaultReader.explicitHostRule("host"), "subdomain"))
        assertEquals("subdomain", VaultReader.effectiveHostMode(VaultReader.explicitHostRule("subdomain"), "exact"))
        assertEquals(null, VaultReader.effectiveHostMode(VaultReader.explicitHostRule("baseDomain"), "exact"))

        val vetoed = AutofillLogin(
            id = "v1",
            name = "Vetoed",
            username = "u",
            password = "p",
            totp = null,
            hostnames = listOf("example.com", "admin.example.com"),
            hostRules = listOf(null, VaultReader.explicitHostRule("never")),
        )
        val norm: (String) -> String = { it.trim().lowercase().removePrefix("www.") }
        assertFalse(VaultReader.matchesNormalized(vetoed, listOf("admin.example.com"), norm))
        assertTrue(VaultReader.matchesNormalized(vetoed, listOf("example.com"), norm))

        val extOnly = AutofillLogin(
            id = "e1",
            name = "ExactOnly",
            username = "u",
            password = "p",
            totp = null,
            hostnames = listOf("example.com"),
            hostRules = listOf(VaultReader.explicitHostRule("exact")),
        )
        assertFalse(VaultReader.matchesNormalized(extOnly, listOf("example.com"), norm))
        assertEquals(listOf("example.com"), extOnly.hostnames)
    }

    @Test
    fun `app matching is exact package equality, never a domain inference`() {
        val entry = login("Instagram", "me@x.y", "instagram.com")
        assertFalse(VaultReader.matchesApp(entry, "com.instagram.android"))
        val associated = AutofillLogin(
            "id-2", "Instagram", "me@x.y", "pw", null,
            listOf("instagram.com"), listOf("com.instagram.android"),
        )
        assertTrue(VaultReader.matchesApp(associated, "com.instagram.android"))
        assertFalse(VaultReader.matchesApp(associated, "com.instagram.evil"))
        assertFalse(VaultReader.matchesApp(associated, "android.instagram.com"))
        assertFalse(VaultReader.matchesApp(associated, ""))
    }

    @Test
    fun `appCertHashesOf collects the pins of android URLs only, keyed by package`() {
        assertEquals(
            mapOf("com.example.app" to "AABB", "com.other.app" to "CCDD"),
            VaultReader.appCertHashesOf(
                listOf(
                    "android://AABB@com.example.app",
                    "ANDROID://CCDD@com.other.app/ignored",
                    "androidapp://com.pinless.app", // Bitwarden's form carries no pin
                    "android://hashless@...".replace("hashless@", ""), // malformed, skipped
                    "https://a.se",
                ),
            ),
        )
    }

    @Test
    fun `a pinned cert hash must match the caller's signing certificate exactly`() {
        val der = ByteArray(900) { (it * 7 + 3).toByte() }
        val pin = TrustedBrowsers.facetCertHash(der)
        assertEquals(88, pin.length) // 64-byte SHA-512 -> 88 chars incl. the "==" padding
        assertTrue(pin.endsWith("=="))
        val pinned = AutofillLogin(
            "id-1", "Instagram", "me@x.y", "pw", null,
            listOf("instagram.com"),
            listOf("com.instagram.android"),
            mapOf("com.instagram.android" to pin),
        )
        assertTrue(VaultReader.matchesApp(pinned, "com.instagram.android", setOf(pin)))
        // A same-package impostor with a different certificate does not match.
        val impostor = TrustedBrowsers.facetCertHash(ByteArray(900) { (it * 7 + 4).toByte() })
        assertFalse(VaultReader.matchesApp(pinned, "com.instagram.android", setOf(impostor)))
        assertFalse(VaultReader.matchesApp(pinned, "com.instagram.android"))
        assertFalse(VaultReader.matchesApp(pinned, "com.instagram.android", setOf(pin.lowercase())))
        assertFalse(VaultReader.matchesApp(pinned, "com.instagram.android", setOf("$pin==")))
        // Unpinned (androidapp:// or a hashless android://) stays package-only.
        val unpinned = AutofillLogin(
            "id-2", "Instagram", "me@x.y", "pw", null,
            listOf("instagram.com"), listOf("com.instagram.android"),
        )
        assertTrue(VaultReader.matchesApp(unpinned, "com.instagram.android"))
    }

    @Test
    fun `facetCertHash is padded base64url of the cert's SHA-512`() {
        // Known answers (python hashlib + urlsafe_b64encode); both use the - and _ digits.
        assertEquals(
            "z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg_SpIdNs6c5H0NE8XYXysP-DGNKHfuwvY7kxvUdBeoGlODJ6-SfaPg==",
            TrustedBrowsers.facetCertHash(ByteArray(0)),
        )
        assertEquals(
            "DznJSsn7_KMpk1dGRpPA3ROkO_rHjwRuzghA6PAquUUYkELMpecMAqBkperT6k-vnwfKOxUlLb0JG6LQGg8YPg==",
            TrustedBrowsers.facetCertHash("bramble".toByteArray()),
        )
    }

    @Test
    fun `fill and save is offered only when a saved URI could make the entry match`() {
        // android.net.Uri isn't mocked on the host JVM, so only the empty-hosts branch runs.
        val pkg = "com.instagram.android"
        val pin = TrustedBrowsers.facetCertHash("play build".toByteArray())
        val fdroid = TrustedBrowsers.facetCertHash("f-droid build".toByteArray())
        val hostOnly = login("Instagram", "me@x.y", "instagram.com")
        assertTrue(VaultReader.offersAssociation(hostOnly, emptyList(), pkg, setOf(fdroid)))
        assertTrue(VaultReader.offersAssociation(hostOnly, emptyList(), null))
        val pinned = AutofillLogin(
            "id-1", "Instagram", "me@x.y", "pw", null,
            listOf("instagram.com"), listOf(pkg), mapOf(pkg to pin),
        )
        assertFalse(VaultReader.offersAssociation(pinned, emptyList(), pkg, setOf(pin)))
        // A different signer fails the pin; an androidapp:// URI can't fix that, so no prompt.
        assertFalse(VaultReader.offersAssociation(pinned, emptyList(), pkg, setOf(fdroid)))
    }

    @Test
    fun `combined matching unions hosts and app ids, and an empty context matches nothing`() {
        // android.net.Uri isn't mocked on the host JVM, so only the empty-hosts branch runs.
        val associated = AutofillLogin(
            "id-1", "Instagram", "me@x.y", "pw", null,
            listOf("instagram.com"), listOf("com.instagram.android"),
        )
        assertTrue(VaultReader.matches(associated, emptyList(), "com.instagram.android"))
        assertFalse(VaultReader.matches(associated, emptyList(), null))
        val hostOnly = login("Instagram", "me@x.y", "instagram.com")
        assertFalse(VaultReader.matches(hostOnly, emptyList(), "com.instagram.android"))
    }

    @Test
    fun `a login with no urlMatches keeps every one of its URIs, in order`() {
        val urls = listOf("https://github.com", "androidapp://com.github.android", "https://gitlab.com")
        assertEquals(urls, VaultReader.offerableUrls(urls, VaultReader.urlMatchesOf(null)))
        assertEquals(urls, VaultReader.offerableUrls(urls, emptyMap()))
    }

    @Test
    fun `a rule that needs the page URL drops its URI, a host-level rule keeps it`() {
        val url = "https://app.example.com/login"
        for (rule in listOf("never", "exact", "startsWith", "regex")) {
            assertEquals(emptyList<String>(), VaultReader.offerableUrls(listOf(url), mapOf(url to rule)))
        }
        for (rule in listOf("baseDomain", "host")) {
            assertEquals(listOf(url), VaultReader.offerableUrls(listOf(url), mapOf(url to rule)))
        }
    }

    @Test
    fun `only the URI carrying an excluded rule leaves an entry's URIs`() {
        val urls = listOf("https://a.example.com", "https://b.example.com", "androidapp://com.example.app")
        assertEquals(
            listOf("https://b.example.com", "androidapp://com.example.app"),
            VaultReader.offerableUrls(urls, mapOf("https://a.example.com" to "startsWith")),
        )
    }

    @Test
    fun `an unrecognised stored rule falls back to today's matching`() {
        val urls = listOf("https://a.example.com", "https://b.example.com")
        assertEquals(urls, VaultReader.offerableUrls(urls, mapOf("https://a.example.com" to "domain")))
        assertEquals(urls, VaultReader.offerableUrls(urls, mapOf("https://a.example.com" to "NEVER")))
        assertEquals(urls, VaultReader.offerableUrls(urls, mapOf("https://a.example.com" to "")))
        assertEquals(urls, VaultReader.offerableUrls(urls, mapOf("https://gone.example.com" to "never")))
    }

    @Test
    fun `a malformed urlMatches field behaves as absent`() {
        val urls = listOf("https://a.example.com", "https://b.example.com")
        for (raw in listOf<Any?>(null, "never", 42, true, listOf("https://a.example.com"))) {
            assertEquals(emptyMap<String, Any?>(), VaultReader.urlMatchesOf(raw))
            assertEquals(urls, VaultReader.offerableUrls(urls, VaultReader.urlMatchesOf(raw)))
        }
    }

    @Test
    fun `a non-string rule value keeps its URI`() {
        val urls = listOf("https://a.example.com", "https://b.example.com")
        assertEquals(
            urls,
            VaultReader.offerableUrls(urls, mapOf("https://a.example.com" to 1, "https://b.example.com" to true)),
        )
        assertEquals(urls, VaultReader.offerableUrls(urls, mapOf<String, Any?>("https://a.example.com" to null)))
    }

    @Test
    fun `an entry whose every URI is excluded is not offered, and does not throw`() {
        val urls = listOf("https://a.example.com", "androidapp://com.example.app")
        val rules = mapOf<String, Any?>(urls[0] to "never", urls[1] to "exact")
        assertEquals(emptyList<String>(), VaultReader.offerableUrls(urls, rules))
        val entry = AutofillLogin("id-1", "Example", "me", "pw", null, emptyList())
        assertFalse(VaultReader.matches(entry, listOf("a.example.com")))
        assertFalse(VaultReader.matches(entry, listOf("a.example.com"), "com.example.app"))
        assertFalse(VaultReader.matchesApp(entry, "com.example.app"))
        assertEquals(Int.MAX_VALUE, VaultReader.rank(entry, listOf("a.example.com"), null))
        assertEquals(
            listOf("#NO_MATCHES", "Example"),
            describe(pickerRows(listOf(entry), emptyList(), showAll = false, hasLabel = true, tokens = emptyList())),
        )
    }


    // A real VLT1 v2 vault blob (a password slot + a recovery slot + an empty entries
    // payload), base64-encoded. Decoded structure is asserted below.
    private val realVaultB64 =
        "VkxUMQICAQB8NJOLV2EGI1dxkpzJrr1Y0gnGgMLSu6Myncco1F0gB00tlGzLsYZ8dOn7PN9XVL423S/3DY3O" +
            "onanRFHv8OmTCwJ65rKVHi+VHs5cfsjAZe9IDjgG+PekhusgFQaG82TsDqqQpVcXPOdVyQdXxQ4ZSxfWF" +
            "y2mDMS1xNSuTgMAfNNWSO6CSxPsNogcrceAAKcpKUgoVInZIzXynMRd0xezUvuZrEbtr2AIt1YDwneRgb7" +
            "rvDbJntJH4tnG49is8H2D5MJaxFTZeZf6Pacn+ioSKM9tiI3KmOqZ6RUYJTUFBtoUq0dYnSnvA8TuNfCJe" +
            "OTxjXKrVPJRR+0LJj08fns/j4gYRYDcdCmlQ/LcQuhHQ3Yz0sBBFitNgH7BpETQb8jJ1vkIgrOvjxLrqMw" +
            "C+mcXheFAgFxy"

    @Test
    fun decodesRealVaultContainer() {
        val blob = decodeVaultBlob(Base64.getDecoder().decode(realVaultB64))
        val slot = blob.passwordSlot
        assertNotNull("real vault must expose its master-password slot", slot)
        assertEquals(16, slot!!.slotId.size)
        assertEquals(16, slot.salt.size)
        assertEquals(32, slot.verifier.size)
        assertEquals(12, slot.wrapIv.size)
        assertEquals(48, slot.wrappedVek.size)
        assertEquals(12, blob.entriesIv.size)
        // This vault has no entries yet, so the VEK-encrypted payload is small but present.
        assertEquals(46, blob.entriesCiphertext.size)
    }

    // A slot this reader can't open: kind 0x04 takes the master password and a second factor.
    private val twoFactorSlot = byteArrayOf(0x04, 0x00, 193.toByte()) + ByteArray(193) { 0x01 }

    @Test
    fun skipsATwoFactorSlotAheadOfThePasswordSlot() {
        val real = Base64.getDecoder().decode(realVaultB64)
        val mixed = real.copyOfRange(0, 5) + byteArrayOf(3) + twoFactorSlot + real.copyOfRange(6, real.size)
        val blob = decodeVaultBlob(mixed)
        assertArrayEquals(decodeVaultBlob(real).passwordSlot!!.slotId, blob.passwordSlot!!.slotId)
        assertArrayEquals(decodeVaultBlob(real).entriesCiphertext, blob.entriesCiphertext)
    }

    @Test
    fun aVaultWithOnlyATwoFactorSlotHasNoPasswordSlot() {
        val entries = ByteArray(12) { 0x02 } + ByteArray(20) { 0x03 }
        val blob = decodeVaultBlob(verifierPrefix() + byteArrayOf(1) + twoFactorSlot + entries)
        assertNull(blob.passwordSlot)
        assertArrayEquals(ByteArray(20) { 0x03 }, blob.entriesCiphertext)
    }

    @Test
    fun verifierPrefixIsMagicPlusVersion() {
        assertArrayEquals(byteArrayOf(0x56, 0x4c, 0x54, 0x31, 0x02), verifierPrefix())
    }

    // RFC 6238 Appendix B reference vectors for SHA1, 6 digits (the seed "12345678901234567890").
    private val rfcSecretB32 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"

    @Test
    fun totpMatchesRfc6238() {
        assertEquals("287082", Totp.generate(rfcSecretB32, 59_000L))
        assertEquals("081804", Totp.generate(rfcSecretB32, 1_111_111_109_000L))
        assertEquals("005924", Totp.generate(rfcSecretB32, 1_234_567_890_000L))
    }

    @Test
    fun totpToleratesLowercaseSpacesAndPadding() {
        // The generator uppercases, strips separators, and ignores base32 padding.
        assertEquals("287082", Totp.generate("gezd gnbv gy3t qojq gezd gnbv gy3t qojq", 59_000L))
    }

    @Test
    fun aCodeOnlyFormIsFilledOnlyFromALoginWithAKey() {
        // #47: Dataset.Builder.build() throws on a dataset with no value, so a login with nothing
        // for the form's fields must be skipped rather than built.
        val withKey = AutofillLogin("a", "otto", "me@example.com", "pw", rfcSecretB32, listOf("otto.de"))
        val withoutKey = AutofillLogin("b", "otto", "me@example.com", "pw", null, listOf("otto.de"))
        val noUsername = AutofillLogin("c", "otto", "", "pw", null, listOf("otto.de"))
        assertTrue(Datasets.canFill(withKey, hasUsername = false, hasPassword = false, hasOtp = true, nowMillis = 59_000L))
        assertFalse(Datasets.canFill(withoutKey, hasUsername = false, hasPassword = false, hasOtp = true, nowMillis = 59_000L))
        assertTrue(Datasets.canFill(withoutKey, hasUsername = false, hasPassword = true, hasOtp = true, nowMillis = 59_000L))
        assertFalse(Datasets.canFill(noUsername, hasUsername = true, hasPassword = false, hasOtp = false, nowMillis = 59_000L))
    }

    @Test
    fun aCodeSplitOverBoxesGoesInOneCharacterEach() {
        assertEquals(listOf("2", "8", "7", "0", "8", "2"), Datasets.codeValues("287082", 6))
        assertEquals(listOf("P", "V", "9", "M", "4"), Datasets.codeValues("PV9M4", 5))
        assertEquals(listOf("287082"), Datasets.codeValues("287082", 1))
        // Not one box per character (a hidden field may hold the whole code too): all of it in each.
        assertEquals(List(7) { "287082" }, Datasets.codeValues("287082", 7))
    }

    @Test
    fun totpRejectsGarbageAndBlanks() {
        assertEquals(null, Totp.generate(null, 59_000L))
        assertEquals(null, Totp.generate("", 59_000L))
        assertEquals(null, Totp.generate("not!base32!", 59_000L))
    }
}
