package app.bramble.mobile

import android.content.Context
import android.net.Uri
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import uniffi.vault_crypto.HostFit
import uniffi.vault_crypto.LoginHosts
import uniffi.vault_crypto.decryptEntry
import uniffi.vault_crypto.decryptWithVek
import uniffi.vault_crypto.fitHosts

// One decrypted login projected for autofill. Mirrors the iOS extension's `Cred` and the
// shared autofill index (autofill-index.ts): only logins with a password reach autofill.
class AutofillLogin(
    val id: String,
    val name: String,
    val username: String,
    val password: String,
    val totp: String?,
    val hostnames: List<String>,
    val apps: List<String> = emptyList(),
    val appCertHashes: Map<String, Set<String>> = emptyMap(),
    /** "exact" or "subdomain" narrows which pages the login matches; null is the default. */
    val subdomainMatch: String? = null,
    val hostRules: List<String?> = emptyList(),
    /** The vault it is in: another may have an entry by the same id. */
    val vaultId: String? = null,
)

// One stored passkey (provider role) extracted from a login entry's `passkeys[]`. All base64
// fields are STANDARD base64 (as stored): credentialId/userHandle/privateKey/prf. privateKey and
// prf are the secrets; the Rust core signs and evaluates with them. Mirrors core's PasskeyCredential.
class StoredPasskey(
    val entryId: String,
    val credentialId: String,
    val rpId: String,
    val userName: String,
    val userHandle: String,
    val privateKey: String,
    /** COSE algorithm. Defaulted to ES256 for records written before imports could be EdDSA. */
    val alg: Int,
    /** Null for a passkey minted before PRF support; one is never minted later. */
    val prf: StoredPrf?,
)

// Reads and decrypts the real VLT1 vault the webview manages. The service runs in our own
// package, so there is no iOS-style App Group or pushed bundle: it reads the encrypted
// blob from Filesystem storage and decrypts it with the shared Rust core once the VEK is
// loaded (biometric cache or master password). Nothing here is readable until unlock.
object VaultReader {

    /**
     * The blob file to fill from: `vaultId`'s namespaced file `vault-<id>.vlt1`, falling back to the
     * pre-namespacing fixed `vault.vlt1` (the app runs the one-time migration on its next launch, but
     * the service can fire before that). Null when nothing is stored yet. By default the vault these
     * screens open (autofillVaultId).
     */
    fun vaultFile(context: Context, vaultId: String? = autofillVaultId(context)): File? {
        vaultId?.let { id ->
            val f = File(context.filesDir, blobFileName(id))
            if (f.exists()) return f
        }
        val flat = File(context.filesDir, BrambleAutofill.VAULT_FILE)
        return if (flat.exists()) flat else null
    }

    /**
     * The vault the autofill screens open: the one unlocked last, in the app (AutofillBridgePlugin's
     * `opened`) or on one of these screens (recordOpened), else the app's active vault. See
     * AutofillVault and docs/multiple-vaults.md.
     */
    fun autofillVaultId(context: Context): String? {
        val listed = AutofillVault.listed(registry(context)).map { it.id }
            .filter { File(context.filesDir, blobFileName(it)).exists() }
        val app = opened(BrambleAutofill.appPrefs(context, BrambleAutofill.APP_OPENED_PREFS))
        val screen = opened(context.getSharedPreferences(BrambleAutofill.SCREEN_OPENED_PREFS, Context.MODE_PRIVATE))
        return AutofillVault.choose(listed, activeVaultId(context), app, screen)
    }

    /** The vaults open here, by their live sessions: the one unlocked last first, then the one used last.
     * The one unlocked last alone when several can't be open. */
    fun liveVaults(context: Context): List<LiveVault> {
        val first = autofillVaultId(context)
        val others = if (BrambleAutofill.severalVaults(context)) menu(context).map { it.first } else emptyList()
        val ids = (listOf(first) + others).distinct()
        return AutofillVault.inOrder(ids.mapNotNull { KeepUnlockedStore.load(context, it) }, first)
    }

    /** `vaultId` as the lists show it, with its logins and those for the page. */
    fun openVault(context: Context, vaultId: String?, logins: List<AutofillLogin>, matches: List<AutofillLogin>) =
        OpenVault(vaultId, vaultName(context, vaultId).orEmpty(), vaultColor(context, vaultId), logins, matches)

    /** `vaultId` was unlocked on these screens: its session starts, and the next screen starts there. */
    fun unlocked(context: Context, vekB64: String, vaultId: String?) {
        KeepUnlockedStore.start(context, vekB64, vaultId)
        vaultId?.let { recordOpened(context, it) }
    }

    /** `vaultId` was filled from or saved to: its session's window starts again, if it has one, and the
     * next screen starts there. */
    fun used(context: Context, vaultId: String?) {
        KeepUnlockedStore.slide(context, vaultId)
        vaultId?.let { recordOpened(context, it) }
    }

    private fun recordOpened(context: Context, vaultId: String) {
        context.getSharedPreferences(BrambleAutofill.SCREEN_OPENED_PREFS, Context.MODE_PRIVATE).edit()
            .putString(BrambleAutofill.OPENED_VAULT, vaultId)
            .putLong(BrambleAutofill.OPENED_AT, System.currentTimeMillis())
            .apply()
    }

    private fun opened(prefs: android.content.SharedPreferences): Opened? {
        val id = prefs.getString(BrambleAutofill.OPENED_VAULT, null) ?: return null
        return Opened(id, prefs.getLong(BrambleAutofill.OPENED_AT, 0L))
    }

    /** The app's vault registry, in its order. Empty before the app has written one. */
    fun registry(context: Context): List<RegistryVault> {
        val raw = BrambleAutofill.appPrefs(context, BrambleAutofill.CAPACITOR_PREFS)
            .getString(BrambleAutofill.PREF_VAULT_REGISTRY, null) ?: return emptyList()
        val vaults = try { JSONObject(raw).optJSONArray("vaults") } catch (e: Exception) { null } ?: return emptyList()
        return (0 until vaults.length()).mapNotNull { i ->
            val v = vaults.optJSONObject(i) ?: return@mapNotNull null
            val id = v.optString("id", "").ifEmpty { return@mapNotNull null }
            RegistryVault(
                id, v.optString("label", ""), if (v.has("number")) v.optInt("number") else null,
                v.optString("color", "").ifEmpty { null }, v.has("hidden") && !v.isNull("hidden"),
            )
        }
    }

    /** The vaults the screens can open, by name: those the app's picker lists and has a file of. */
    fun menu(context: Context): List<Pair<String, String>> {
        val collator = java.text.Collator.getInstance()
        return AutofillVault.listed(registry(context))
            .mapIndexed { i, v -> v.id to v.name(i) }
            .filter { File(context.filesDir, blobFileName(it.first)).exists() }
            .sortedWith { a, b -> collator.compare(a.second, b.second) }
    }

    /** `vaultId`'s name as the app shows it, or null for a vault the registry doesn't have. */
    fun vaultName(context: Context, vaultId: String?): String? {
        val all = registry(context)
        val listed = AutofillVault.listed(all)
        val at = listed.indexOfFirst { it.id == vaultId }
        if (at >= 0) return listed[at].name(at)
        val index = all.indexOfFirst { it.id == vaultId }
        return if (index >= 0) all[index].name(index) else null
    }

    private fun blobFileName(id: String): String = "vault-$id.vlt1"

    /**
     * The vault the app is currently in (single-active), read from the same Capacitor prefs the
     * webview writes: `meta:active-vault` (a JSON string) else the first registered vault. Mirrors
     * sync-manager's activeVaultId. Null on a pre-migration install (no registry yet), so callers
     * fall back to the fixed blob path.
     */
    fun activeVaultId(context: Context): String? {
        val prefs = BrambleAutofill.appPrefs(context, BrambleAutofill.CAPACITOR_PREFS)
        prefs.getString(BrambleAutofill.PREF_ACTIVE_VAULT, null)?.let { raw ->
            val v = try { JSONTokener(raw).nextValue() } catch (e: Exception) { null }
            if (v is String && v.isNotEmpty()) return v
        }
        val regRaw = prefs.getString(BrambleAutofill.PREF_VAULT_REGISTRY, null) ?: return null
        return try {
            JSONObject(regRaw).optJSONArray("vaults")?.optJSONObject(0)?.optString("id", "")
                ?.ifEmpty { null }
        } catch (e: Exception) {
            null
        }
    }

    /**
     * `vaultId`'s colour (a key such as "sky") from the same registry, so the autofill screens are in
     * its tint as the app is. Null for a vault with none, or no registry yet.
     */
    fun vaultColor(context: Context, vaultId: String?): String? =
        registry(context).firstOrNull { it.id == vaultId }?.color

    fun hasVault(context: Context): Boolean = vaultFile(context) != null

    /** Decode the VLT1 container (slots + encrypted entries blob). No secrets revealed. */
    fun decode(context: Context, vaultId: String?): VaultBlob {
        val f = vaultFile(context, vaultId) ?: throw IllegalStateException("no vault stored")
        return decodeVaultBlob(f.readBytes())
    }

    /** `vaultId`'s every live login with a password, plus the picker's new ones the app hasn't saved yet.
     * The vault must be open. */
    fun readLogins(context: Context, vaultId: String?): List<AutofillLogin> =
        withPending(readVaultLogins(context, vaultId), readPendingLogins(context, vaultId))

    /**
     * Decrypt every live login. The caller MUST hold the vault open first (CoreSession). Returns
     * logins in vault order.
     *
     * Archived entries (`archivedAt` present) are skipped. This service reads the vault
     * file itself rather than the index core builds, so it repeats the rule that
     * `core/vault/autofill-index.ts` applies for every other surface.
     */
    private fun readVaultLogins(context: Context, vaultId: String?): List<AutofillLogin> {
        val blob = decode(context, vaultId)
        if (blob.entriesCiphertext.isEmpty()) return emptyList()
        val outerJson = decryptWithVek(b64(blob.entriesIv), b64(blob.entriesCiphertext), vaultId)
        val entries = JSONObject(outerJson).optJSONArray("entries") ?: JSONArray()
        val out = ArrayList<AutofillLogin>(entries.length())
        for (i in 0 until entries.length()) {
            val enc = entries.getJSONObject(i)
            val plaintext = decryptEntry(
                enc.getString("ciphertext"),
                enc.getString("iv"),
                enc.getString("wrappedDek"),
                enc.getString("dekIv"),
                vaultId,
            )
            val data = JSONObject(plaintext)
            if (data.optString("type", "login") != "login") continue
            if (isArchived(data)) continue
            val password = data.optString("password", "")
            if (password.isEmpty()) continue
            val urls = urlsListOf(data.optJSONArray("urls"))
            val urlMatches = urlMatchesOf(data.opt("urlMatches"))
            val offerable = offerableUrls(urls, urlMatches)
            val (hostnames, hostRules) = hostnamesWithRules(urls, urlMatches)
            out.add(
                AutofillLogin(
                    id = enc.getString("id"),
                    name = data.optString("name", ""),
                    username = data.optString("username", ""),
                    password = password,
                    totp = data.optString("totp", "").ifEmpty { null },
                    hostnames = hostnames,
                    apps = appIdsOf(offerable),
                    appCertHashes = appCertHashesOf(offerable),
                    subdomainMatch = data.optString("subdomainMatch", "").ifEmpty { null },
                    hostRules = hostRules,
                    vaultId = vaultId,
                )
            )
        }
        return out
    }

    /**
     * Decrypt every login's passkeys (provider role). The caller MUST hold the vault open
     * first, exactly like readLogins. Reads the `passkeys[]` array off each login entry; all
     * base64 fields stay STANDARD base64 (as stored) - WebauthnJson converts to b64url and the
     * Rust core consumes them verbatim. Returns every stored passkey on a live login (those on
     * an archived one are skipped, as in readLogins); callers filter by rpId.
     */
    fun readPasskeys(context: Context, vaultId: String?): List<StoredPasskey> {
        val blob = decode(context, vaultId)
        if (blob.entriesCiphertext.isEmpty()) return emptyList()
        val outerJson = decryptWithVek(b64(blob.entriesIv), b64(blob.entriesCiphertext), vaultId)
        val entries = JSONObject(outerJson).optJSONArray("entries") ?: JSONArray()
        val out = ArrayList<StoredPasskey>()
        for (i in 0 until entries.length()) {
            val enc = entries.getJSONObject(i)
            val plaintext = decryptEntry(
                enc.getString("ciphertext"),
                enc.getString("iv"),
                enc.getString("wrappedDek"),
                enc.getString("dekIv"),
                vaultId,
            )
            val data = JSONObject(plaintext)
            if (data.optString("type", "login") != "login") continue
            if (isArchived(data)) continue
            val passkeys = data.optJSONArray("passkeys") ?: continue
            val entryId = enc.getString("id")
            for (j in 0 until passkeys.length()) {
                storedPasskey(passkeys.optJSONObject(j) ?: continue, entryId)?.let { out.add(it) }
            }
        }
        return out
    }

    // One passkey record (a vault entry's, or a pending handoff's) as a StoredPasskey; null when it
    // lacks what signing needs.
    private fun storedPasskey(pk: JSONObject, entryId: String): StoredPasskey? {
        val credentialId = pk.optString("credentialId", "")
        val rpId = pk.optString("rpId", "")
        val privateKey = pk.optString("privateKey", "")
        if (credentialId.isEmpty() || rpId.isEmpty() || privateKey.isEmpty()) return null
        if (PasskeyPolicy.isReservedRpId(rpId)) return null
        val alg = signingAlg(pk.opt("alg")) ?: return null
        val prf = pk.optJSONObject("prf")
        val withUV = prf?.optString("credWithUV", "").orEmpty()
        val withoutUV = prf?.optString("credWithoutUV", "").orEmpty()
        return StoredPasskey(
            entryId = entryId,
            credentialId = credentialId,
            rpId = rpId,
            userName = pk.optString("userName", ""),
            userHandle = pk.optString("userHandle", ""),
            privateKey = privateKey,
            alg = alg,
            prf = if (withUV.isEmpty() || withoutUV.isEmpty()) null else StoredPrf(withUV, withoutUV),
        )
    }

    // What to sign with. optInt cuts a longer number down to one that may name another algorithm.
    internal fun signingAlg(stored: Any?): Int? = if (stored == null) -7 else stored as? Int

    /**
     * Passkeys the credential provider just minted but the main app hasn't drained into the vault
     * yet (PendingPasskey file). Lets a freshly-created passkey be used immediately, before the
     * app reconciles it - the Android analog of the iOS create-time bridge. `vaultId` must be open;
     * one another vault sealed is skipped. Callers merge with readPasskeys (dedup by credentialId).
     */
    fun readPendingPasskeys(context: Context, vaultId: String?): List<StoredPasskey> {
        // A plain read: EncryptedHandoff writes by rename, so this never sees half a file.
        val file = EncryptedHandoff.file(context, PendingPasskey.FILE)
        if (!file.exists()) return emptyList()
        val arr = try { JSONArray(file.readText()) } catch (e: Exception) { return emptyList() }
        val out = ArrayList<StoredPasskey>(arr.length())
        for (i in 0 until arr.length()) {
            val e = arr.optJSONObject(i) ?: continue
            val iv = e.optString("iv")
            val ct = e.optString("ciphertext")
            if (iv.isEmpty() || ct.isEmpty()) continue
            try {
                storedPasskey(JSONObject(decryptWithVek(iv, ct, vaultId)), "")?.let { out.add(it) }
            } catch (e: Exception) {
                // Skip an entry we can't decrypt/parse.
            }
        }
        return out
    }

    // Logins made with "New login" that the app hasn't saved yet (PendingLogin). One another vault
    // sealed doesn't decrypt and is skipped.
    private fun readPendingLogins(context: Context, vaultId: String?): List<AutofillLogin> {
        val arr = EncryptedHandoff.peek(context, PendingLogin.FILE)
        val out = ArrayList<AutofillLogin>(arr.length())
        for (i in 0 until arr.length()) {
            val record = arr.optJSONObject(i) ?: continue
            val iv = record.optString("iv")
            try {
                val data = JSONObject(decryptWithVek(iv, record.optString("ciphertext"), vaultId))
                val password = data.optString("password", "")
                if (password.isEmpty()) continue
                val urls = listOf(data.optString("url", ""), data.optString("website", "")).filter { it.isNotEmpty() }
                out.add(
                    AutofillLogin(
                        id = "pending:$iv",
                        name = data.optString("name", ""),
                        username = data.optString("username", ""),
                        password = password,
                        totp = null,
                        hostnames = hostnamesOf(urls),
                        apps = appIdsOf(urls),
                        appCertHashes = appCertHashesOf(urls),
                        vaultId = vaultId,
                    )
                )
            } catch (e: Exception) {
                // Another vault's, or unreadable.
            }
        }
        return out
    }

    /** An entry the user has archived: present and non-zero `archivedAt`, absent means live. */
    private fun isArchived(data: JSONObject): Boolean = data.optLong("archivedAt", 0L) > 0L

    private fun hostnamesWithRules(
        urls: List<String>,
        urlMatches: Map<String, Any?>,
    ): Pair<List<String>, List<String?>> {
        val hostnames = ArrayList<String>(urls.size)
        val rules = ArrayList<String?>(urls.size)
        for (url in urls) {
            val h = extractHostname(url)
            if (h.isNotEmpty()) {
                hostnames.add(h)
                rules.add(explicitHostRule(urlMatches[url]))
            }
        }
        return hostnames to rules
    }

    internal fun explicitHostRule(rule: Any?): String? = when (rule) {
        "host", "subdomain", "baseDomain", "never" -> rule as String
        "exact", "startsWith", "regex" -> "extensionOnly"
        else -> null
    }

    private fun hostnamesOf(urls: List<String>): List<String> {
        val out = ArrayList<String>(urls.size)
        for (url in urls) {
            val h = extractHostname(url)
            if (h.isNotEmpty()) out.add(h)
        }
        return out
    }

    // Packages behind androidapp:// and android:// URLs only; other platforms' schemes
    // are not Android identities.
    internal fun appIdsOf(urls: List<String>): List<String> {
        val out = ArrayList<String>()
        for (url in urls) {
            val s = url.trim()
            val schemeEnd = s.indexOf("://")
            if (schemeEnd <= 0) continue
            val scheme = s.substring(0, schemeEnd).lowercase()
            if (scheme != "androidapp" && scheme != "android") continue
            val rest = s.substring(schemeEnd + 3)
            val host = (if (rest.contains('@')) rest.substringAfter('@') else rest)
                .substringBefore('/').substringBefore('?').substringBefore(':')
            if (host.isNotEmpty() && host !in out) out.add(host)
        }
        return out
    }

    // How an app is saved: `android://<hash>@<package>`, which another app under the same name
    // doesn't match. The first hash is the one every phone can prove (TrustedBrowsers.signingCertHashes).
    fun appUri(packageName: String, certHashes: Set<String>): String =
        certHashes.firstOrNull()?.let { "android://$it@$packageName" } ?: "androidapp://$packageName"

    // Cert hashes pinned by android://<hash>@<package> URLs, keyed by package. An app from two stores
    // has two signers, and a login linked to both has both.
    internal fun appCertHashesOf(urls: List<String>): Map<String, Set<String>> {
        val out = HashMap<String, MutableSet<String>>()
        for (url in urls) {
            val s = url.trim()
            val schemeEnd = s.indexOf("://")
            if (schemeEnd <= 0) continue
            if (s.substring(0, schemeEnd).lowercase() != "android") continue
            val rest = s.substring(schemeEnd + 3)
            if (!rest.contains('@')) continue
            val hash = rest.substringBefore('@')
            val pkg = rest.substringAfter('@')
                .substringBefore('/').substringBefore('?').substringBefore(':')
            if (hash.isNotEmpty() && pkg.isNotEmpty()) out.getOrPut(pkg) { mutableSetOf() }.add(hash)
        }
        return out
    }

    private fun urlsListOf(urls: JSONArray?): List<String> {
        if (urls == null) return emptyList()
        return (0 until urls.length()).map { urls.optString(it, "") }
    }

    private val fullPageUrlRules = setOf("never", "exact", "startsWith", "regex")

    internal fun urlMatchesOf(raw: Any?): Map<String, Any?> {
        val stored = raw as? JSONObject ?: return emptyMap()
        val out = HashMap<String, Any?>(stored.length())
        for (key in stored.keys()) out[key] = stored.opt(key)
        return out
    }

    internal fun offerableUrls(urls: List<String>, urlMatches: Map<String, Any?>): List<String> =
        urls.filter { !needsFullPageUrl(urlMatches[it]) }

    private fun needsFullPageUrl(rule: Any?): Boolean = rule is String && rule in fullPageUrlRules

    // Same rule as core's extractHostname: no "://" reads as https, so a bare "github.com"
    // or "nas.local:5000" yields its host.
    private fun extractHostname(url: String): String {
        val raw = url.trim()
        if (raw.isEmpty()) return ""
        val host = Uri.parse(if (raw.contains("://")) raw else "https://$raw").host
        return host ?: raw
    }

    // How each login fits a site, null for one that doesn't. The Rust core decides (core-rust's
    // host_match.rs), as it does for iOS and the desktop. One call for them all: each call costs.
    private fun fits(logins: List<AutofillLogin>, hosts: List<String>): List<HostFit?> {
        if (hosts.isEmpty() || logins.all { it.hostnames.isEmpty() }) return logins.map { null }
        return fitHosts(
            logins.map { LoginHosts(it.hostnames, it.hostRules, it.subdomainMatch) },
            page = hosts,
            parents = emptyList(),
        )
    }

    // The logins to offer, closest first (#183): one linked to the calling app counts as the page's
    // own. `pageInApp` is the host of a website the app is showing, empty when it can't be told, and
    // null on the app's own screens. A link to the app is not enough there: the login must be the
    // website's too.
    fun offered(
        logins: List<AutofillLogin>,
        requestedHosts: List<String>,
        callerPackage: String?,
        callerCertHashes: Set<String> = emptySet(),
        pageInApp: String? = null,
    ): List<AutofillLogin> {
        val here = fits(logins, requestedHosts)
        val linked = logins.map { callerPackage != null && matchesApp(it, callerPackage, callerCertHashes) }
        val onPage = if (pageInApp.isNullOrEmpty() || true !in linked) null else fits(logins, listOf(pageInApp))
        return logins.indices
            .filter { here[it] != null || (linked[it] && (pageInApp == null || onPage?.get(it) != null)) }
            .sortedBy { if (linked[it]) 0u else here[it]?.rank ?: UInt.MAX_VALUE }
            .map { logins[it] }
    }

    // Exact package equality only: a package name is never reversed into a domain. A pinned
    // android://<hash>@<package> hash must additionally match the caller's facetCertHash
    // exactly - base64url has no spelling to normalize.
    fun matchesApp(
        login: AutofillLogin,
        callerPackage: String,
        callerCertHashes: Set<String> = emptySet(),
    ): Boolean {
        if (callerPackage.isEmpty() || callerPackage !in login.apps) return false
        val pinned = login.appCertHashes[callerPackage] ?: return true
        return callerCertHashes.any { it in pinned }
    }

    fun matches(
        login: AutofillLogin,
        requestedHosts: List<String>,
        callerPackage: String? = null,
        callerCertHashes: Set<String> = emptySet(),
        pageInApp: String? = null,
    ): Boolean = offered(listOf(login), requestedHosts, callerPackage, callerCertHashes, pageInApp).isNotEmpty()

    /** What "fill and save" adds to a login: the site or app asking, or the website that app is showing. */
    enum class Link { CALLER, PAGE_IN_APP }

    // What to offer to add to a non-matching pick, if anything. An entry pinned to another signer of
    // the caller's package takes this one too, unless the caller's signer can't be read: a URI
    // without one can't override a pin.
    fun linkToOffer(
        login: AutofillLogin,
        requestedHosts: List<String>,
        callerPackage: String?,
        callerCertHashes: Set<String> = emptySet(),
        pageInApp: String? = null,
    ): Link? = when {
        matches(login, requestedHosts, callerPackage, callerCertHashes, pageInApp) -> null
        callerPackage == null || callerPackage !in login.apps -> Link.CALLER
        !matchesApp(login, callerPackage, callerCertHashes) ->
            if (callerCertHashes.isEmpty()) null else Link.CALLER
        !pageInApp.isNullOrEmpty() -> Link.PAGE_IN_APP
        else -> null
    }

    private fun b64(bytes: ByteArray): String = Base64.encodeToString(bytes, Base64.NO_WRAP)
}
