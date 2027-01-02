package app.bramble.mobile

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// Host-JVM tests for the pure-Kotlin logic the autofill provider relies on, which can't be exercised
// on-device without the master password.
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
            is PickerRow.VaultName -> "@${it.vault}"
            is PickerRow.Unlock -> "unlock ${it.name}"
        }
    }

    private fun open(name: String, logins: List<AutofillLogin>, matches: List<AutofillLogin> = emptyList()) =
        OpenVault("id-$name", name, null, logins, matches)

    /** The rows with one vault open and no other. */
    private fun pickerRows(
        logins: List<AutofillLogin>,
        matches: List<AutofillLogin>,
        showAll: Boolean,
        hasLabel: Boolean,
        tokens: List<String>,
        canCreate: Boolean = false,
    ) = pickerRows(listOf(open("Personal", logins, matches)), emptyList(), showAll, hasLabel, tokens, canCreate)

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

    // --- several vaults ---

    private val shop = login("Shop", "home@example.com", "shop.example.com")
    private val bank = login("Bank", "home@example.com", "bank.example.com")
    private val both = listOf(open("Personal", vault, listOf(github)), open("Family", listOf(bank, shop), listOf(shop)))
    private val work = listOf("id-Work" to "Work")

    @Test
    fun `each open vault's logins are under its name, matches and the rest alike`() {
        assertEquals(
            listOf("#MATCHES", "@0", "GitHub", "@1", "Shop", "#OTHER_LOGINS", "@0", "GitLab", "Netflix", "@1", "Bank"),
            describe(pickerRows(both, emptyList(), showAll = false, hasLabel = true, tokens = emptyList())),
        )
        assertEquals(
            listOf("#ALL_LOGINS", "@0", "GitHub", "GitLab", "Netflix", "@1", "Bank", "Shop"),
            describe(pickerRows(both, emptyList(), showAll = true, hasLabel = true, tokens = emptyList())),
        )
    }

    @Test
    fun `a vault is named even when it is the only one with a match, and left out with none`() {
        val vaults = listOf(open("Personal", vault), open("Family", listOf(bank, shop), listOf(shop)))
        assertEquals(
            listOf("#MATCHES", "@1", "Shop", "#OTHER_LOGINS", "@0", "GitHub", "GitLab", "Netflix", "@1", "Bank"),
            describe(pickerRows(vaults, emptyList(), showAll = false, hasLabel = true, tokens = emptyList())),
        )
        assertEquals(
            listOf("@1", "Bank"),
            describe(pickerRows(vaults, emptyList(), showAll = false, hasLabel = true, tokens = searchTokens("bank"))),
        )
    }

    @Test
    fun `the row that ends a vault's group says so`() {
        val rows = pickerRows(both, emptyList(), showAll = true, hasLabel = true, tokens = emptyList())
        assertEquals(
            listOf("GitHub" to false, "GitLab" to false, "Netflix" to true, "Bank" to false, "Shop" to true),
            rows.filterIsInstance<PickerRow.Login>().map { it.login.name to it.last },
        )
        val alone = pickerRows(vault, emptyList(), showAll = true, hasLabel = true, tokens = emptyList())
        assertTrue(alone.filterIsInstance<PickerRow.Login>().all { it.vault == null })
    }

    @Test
    fun `two vaults with an entry by the same id keep their own`() {
        // A vault restored from a backup of another has the same ids.
        val vaults = listOf(open("Personal", vault, listOf(github)), open("Restored", vault))
        assertEquals(
            listOf("#MATCHES", "@0", "GitHub", "#OTHER_LOGINS", "@0", "GitLab", "Netflix", "@1", "GitHub", "GitLab", "Netflix"),
            describe(pickerRows(vaults, emptyList(), showAll = false, hasLabel = true, tokens = emptyList())),
        )
    }

    @Test
    fun `a closed vault is a row, after the page's logins or before the rest`() {
        assertEquals(
            listOf("#MATCHES", "GitHub", "unlock Work", "#OTHER_LOGINS", "GitLab", "Netflix"),
            describe(pickerRows(both.take(1), work, showAll = false, hasLabel = true, tokens = emptyList())),
        )
        assertEquals(
            listOf("+NEW", "#NO_MATCHES", "unlock Work", "GitHub", "GitLab", "Netflix"),
            describe(pickerRows(listOf(open("Personal", vault)), work, showAll = false, hasLabel = true, tokens = emptyList(), canCreate = true)),
        )
        // Over the heading, which counts the logins below it.
        assertEquals(
            listOf("unlock Work", "#ALL_LOGINS", "GitHub", "GitLab", "Netflix"),
            describe(pickerRows(both.take(1), work, showAll = true, hasLabel = true, tokens = emptyList())),
        )
        assertEquals(
            listOf("!NO_RESULTS", "unlock Work"),
            describe(pickerRows(both, work, showAll = false, hasLabel = true, tokens = searchTokens("zzz"))),
        )
        assertEquals(
            listOf("unlock Work"),
            describe(pickerRows(listOf(open("Personal", emptyList())), work, showAll = false, hasLabel = true, tokens = emptyList())),
        )
    }

    @Test
    fun `a new login starts in the vault that has one for the page, else the one used last`() {
        assertEquals("Family", vaultForNew(listOf(open("Personal", vault), both[1]))?.name)
        assertEquals("Personal", vaultForNew(both)?.name)
        assertEquals("Personal", vaultForNew(listOf(open("Personal", vault), open("Family", listOf(shop))))?.name)
        assertNull(vaultForNew(emptyList()))
    }

    @Test
    fun `a suggestion names its vault before the username once several are open`() {
        assertEquals("me", Datasets.secondLine(github, null))
        assertEquals("Family · home@example.com", Datasets.secondLine(shop, both[1]))
        assertEquals("Family", Datasets.secondLine(login("Wi-Fi", ""), both[1]))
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

    @Test
    fun `a login saved for an app's website doesn't hide one made in the app`() {
        val web = AutofillLogin("id-web", "Collie", "me", "s3cret", null, listOf("collie.im"))
        val app = AutofillLogin("id-app", "Collie", "me", "s3cret", null, emptyList(), apps = listOf("im.collie.app"))
        val made = AutofillLogin(
            "pending:1", "Collie", "me", "s3cret", null, listOf("im.collie.app", "collie.im"), apps = listOf("im.collie.app"),
        )
        assertEquals(listOf("id-web", "pending:1"), withPending(listOf(web), listOf(made)).map { it.id })
        assertEquals(listOf("id-app"), withPending(listOf(app), listOf(made)).map { it.id })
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

    @Test
    fun `a passkey is signed with the algorithm stored for it, or not at all`() {
        assertEquals(-7, VaultReader.signingAlg(-7))
        assertEquals(-8, VaultReader.signingAlg(-8))
        // One saved before passkeys named theirs.
        assertEquals(-7, VaultReader.signingAlg(null))
        // The last would be -7 if its high half were dropped.
        for (alg in listOf(1.5, 1e300, "-7", Long.MAX_VALUE, 4_294_967_289L)) assertNull(VaultReader.signingAlg(alg))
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
    fun `a website's rule becomes one a bare host can answer`() {
        for (rule in listOf("host", "subdomain", "baseDomain", "never")) assertEquals(rule, VaultReader.explicitHostRule(rule))
        for (rule in listOf("exact", "startsWith", "regex")) assertEquals("extensionOnly", VaultReader.explicitHostRule(rule))
        for (rule in listOf(null, "", "NEVER", 1)) assertNull(VaultReader.explicitHostRule(rule))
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
            mapOf("com.example.app" to setOf("AABB", "EEFF"), "com.other.app" to setOf("CCDD")),
            VaultReader.appCertHashesOf(
                listOf(
                    "android://AABB@com.example.app",
                    "android://EEFF@com.example.app/",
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
            mapOf("com.instagram.android" to setOf(pin)),
        )
        assertTrue(VaultReader.matchesApp(pinned, "com.instagram.android", setOf(pin)))
        // A same-package impostor with a different certificate does not match.
        val impostor = TrustedBrowsers.facetCertHash(ByteArray(900) { (it * 7 + 4).toByte() })
        assertFalse(VaultReader.matchesApp(pinned, "com.instagram.android", setOf(impostor)))
        assertFalse(VaultReader.matchesApp(pinned, "com.instagram.android"))
        assertFalse(VaultReader.matchesApp(pinned, "com.instagram.android", setOf(pin.lowercase())))
        assertFalse(VaultReader.matchesApp(pinned, "com.instagram.android", setOf("$pin==")))
        // An app that changed its signing key still proves the one it was saved with.
        assertTrue(VaultReader.matchesApp(pinned, "com.instagram.android", linkedSetOf(pin, impostor)))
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
        // The Rust core isn't on the host JVM, so only the empty-hosts branch runs.
        val pkg = "com.instagram.android"
        val pin = TrustedBrowsers.facetCertHash("play build".toByteArray())
        val fdroid = TrustedBrowsers.facetCertHash("f-droid build".toByteArray())
        val hostOnly = login("Instagram", "me@x.y", "instagram.com")
        assertEquals(VaultReader.Link.CALLER, VaultReader.linkToOffer(hostOnly, emptyList(), pkg, setOf(fdroid)))
        assertEquals(VaultReader.Link.CALLER, VaultReader.linkToOffer(hostOnly, emptyList(), null))
        val pinned = AutofillLogin(
            "id-1", "Instagram", "me@x.y", "pw", null,
            listOf("instagram.com"), listOf(pkg), mapOf(pkg to setOf(pin)),
        )
        assertNull(VaultReader.linkToOffer(pinned, emptyList(), pkg, setOf(pin)))
        // Another build of the app, from another store, is linked by its own certificate.
        assertEquals(VaultReader.Link.CALLER, VaultReader.linkToOffer(pinned, emptyList(), pkg, setOf(fdroid)))
        assertEquals(
            VaultReader.Link.CALLER,
            VaultReader.linkToOffer(pinned, emptyList(), pkg, setOf(fdroid), "instagram.com"),
        )
        // One whose certificate can't be read has nothing to add that would match.
        assertNull(VaultReader.linkToOffer(pinned, emptyList(), pkg))
        // A page that can't be told has no address to add.
        assertNull(VaultReader.linkToOffer(pinned, emptyList(), pkg, setOf(pin), ""))
    }

    @Test
    fun `an app is saved with its signing certificate, and the saved link matches that app only`() {
        val pkg = "com.instagram.android"
        val play = TrustedBrowsers.facetCertHash("play build".toByteArray())
        val fdroid = TrustedBrowsers.facetCertHash("f-droid build".toByteArray())
        val uri = VaultReader.appUri(pkg, setOf(play))
        assertEquals("android://$play@$pkg", uri)
        fun linked(vararg urls: String) = AutofillLogin(
            "id-1", "Instagram", "me@x.y", "pw", null, emptyList(),
            VaultReader.appIdsOf(urls.toList()), VaultReader.appCertHashesOf(urls.toList()),
        )
        assertTrue(VaultReader.matchesApp(linked(uri), pkg, setOf(play)))
        assertFalse(VaultReader.matchesApp(linked(uri), pkg, setOf(fdroid)))
        val both = linked(uri, VaultReader.appUri(pkg, setOf(fdroid)))
        assertTrue(VaultReader.matchesApp(both, pkg, setOf(play)))
        assertTrue(VaultReader.matchesApp(both, pkg, setOf(fdroid)))
        // A certificate that can't be read leaves the name alone, as saved links have been.
        assertEquals("androidapp://$pkg", VaultReader.appUri(pkg, emptySet()))
        assertTrue(VaultReader.matchesApp(linked("androidapp://$pkg"), pkg, setOf(fdroid)))
    }

    @Test
    fun `an app that changed its signing key is saved under its first one`() {
        // Android 12 and older keep the first key, newer versions the last: both can prove the first.
        val pkg = "com.example.app"
        val first = TrustedBrowsers.facetCertHash("first key".toByteArray())
        val second = TrustedBrowsers.facetCertHash("second key".toByteArray())
        val saved = VaultReader.appUri(pkg, linkedSetOf(first, second))
        assertEquals("android://$first@$pkg", saved)
        val login = AutofillLogin(
            "id-1", "Example", "me@x.y", "pw", null, emptyList(),
            listOf(pkg), VaultReader.appCertHashesOf(listOf(saved)),
        )
        assertTrue(VaultReader.matchesApp(login, pkg, setOf(first)))
        assertTrue(VaultReader.matchesApp(login, pkg, linkedSetOf(first, second)))
        assertFalse(VaultReader.matchesApp(login, pkg, setOf(second)))
    }

    @Test
    fun `combined matching unions hosts and app ids, and an empty context matches nothing`() {
        // The Rust core isn't on the host JVM, so only the empty-hosts branch runs.
        val associated = AutofillLogin(
            "id-1", "Instagram", "me@x.y", "pw", null,
            listOf("instagram.com"), listOf("com.instagram.android"),
        )
        assertTrue(VaultReader.matches(associated, emptyList(), "com.instagram.android"))
        assertFalse(VaultReader.matches(associated, emptyList(), null))
        // Nor does a link to the app on a page in it that names no site. AppLinkInstrumentedTest has the rest.
        assertFalse(VaultReader.matches(associated, emptyList(), "com.instagram.android", pageInApp = ""))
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
        assertEquals(
            listOf("#NO_MATCHES", "Example"),
            describe(pickerRows(listOf(entry), emptyList(), showAll = false, hasLabel = true, tokens = emptyList())),
        )
    }


    @Test
    fun verifierPrefixIsMagicPlusVersion() {
        assertArrayEquals(byteArrayOf(0x56, 0x4c, 0x54, 0x31, 0x02), verifierPrefix())
    }

    @Test
    fun aCodeOnlyFormIsFilledOnlyFromALoginWithAKey() {
        // #47: Dataset.Builder.build() throws on a dataset with no value, so a login with nothing
        // for the form's fields must be skipped rather than built. One with a key makes its code in
        // the Rust core, so TotpInstrumentedTest has that half.
        val withoutKey = AutofillLogin("b", "otto", "me@example.com", "pw", null, listOf("otto.de"))
        val noUsername = AutofillLogin("c", "otto", "", "pw", null, listOf("otto.de"))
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
    fun aLoginWithoutAKeyMakesNoCode() {
        assertEquals(null, Totp.generate(null, 59_000L))
        assertEquals(null, Totp.generate("", 59_000L))
    }
}
