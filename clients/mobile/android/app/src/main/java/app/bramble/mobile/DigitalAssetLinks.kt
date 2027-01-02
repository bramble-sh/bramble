package app.bramble.mobile

import android.content.Context
import android.util.Log
import java.io.IOException
import java.net.InetAddress
import java.net.URL
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import org.json.JSONArray

// Digital Asset Links: safely restores native-app -> web autofill. A non-browser app has no
// trustworthy web domain (its webDomain is spoofable and its package name is not a web identity),
// so we never auto-match one on a guess. Instead we CONFIRM the association: fetch the candidate
// domain's https://<domain>/.well-known/assetlinks.json and require a statement that grants THIS
// app (its package + real signing cert) a credential relation. Only then do we offer that domain's
// logins. So com.github.android fills github.com only because github.com's assetlinks.json vouches
// for it. See docs/mobile-port.md.
//
// The check is I/O, so verifiedDomainsFor() never blocks the autofill request: it serves a cached
// result and refreshes in the background. The first request for a new app therefore shows the
// searchable list; once the cache warms, later requests auto-fill. Passkeys use appMayUseRpId(),
// which blocks instead: the request names its own rpId, and there is no list to fall back to.
object DigitalAssetLinks {

    private const val PREFS = "bramble_dal_cache"
    private const val RP_PREFS = "bramble_dal_rp_cache"
    private val TTL_MS = TimeUnit.DAYS.toMillis(7)
    private const val CONNECT_TIMEOUT_MS = 4000
    private const val READ_TIMEOUT_MS = 4000
    private const val MAX_BODY_BYTES = 256 * 1024

    // Relations that let a domain vouch for an app handling its logins.
    private val ACCEPTED_RELATIONS =
        setOf("delegate_permission/common.get_login_creds", "delegate_permission/common.handle_all_urls")

    // A check that got no answer (offline, a server error) says nothing about the app, so it isn't
    // cached: it is asked again, no sooner than this.
    private val RETRY_MS = TimeUnit.MINUTES.toMillis(5)
    private val retryAt = ConcurrentHashMap<String, Long>()

    // Packages with a refresh in flight, so concurrent fill requests don't fetch in parallel.
    private val refreshing = Collections.synchronizedSet(HashSet<String>())

    /** One `statement` from an assetlinks.json file, reduced to the fields the grant check needs. */
    internal data class AssetStatement(
        val relations: List<String>,
        val namespace: String,
        val packageName: String,
        val certFingerprints: List<String>,
    )

    /** Verified web domains this app is associated with, from the cache. NON-BLOCKING: on a cache
     * miss or a stale entry it kicks off a background refresh and returns whatever is cached now
     * (possibly empty). */
    fun verifiedDomainsFor(context: Context, packageName: String?): List<String> {
        val pkg = packageName ?: return emptyList()
        val fingerprints = TrustedBrowsers.signingFingerprints(context.packageManager, pkg)
        val cached = readCache(context, pkg, fingerprints)
        if (cached == null || cached.expiresAt <= nowMillis()) refreshAsync(context, pkg, fingerprints)
        return cached?.domains ?: emptyList()
    }

    /**
     * The website to save beside an app's own link on a new login, so the site and its other apps
     * are offered it too (#393). It stays on the login, so unlike a fill it needs a check that is
     * still current. NON-BLOCKING: the fill request before the save started the check.
     * `pageHosts` are the web pages in the form: a login for another site, typed in the app's
     * in-app browser, isn't the app's own. A hybrid app's own screens are pages on localhost.
     */
    fun websiteToSaveFor(context: Context, packageName: String?, pageHosts: List<String>): String? {
        val pkg = packageName ?: return null
        val fingerprints = TrustedBrowsers.signingFingerprints(context.packageManager, pkg)
        val cached = readCache(context, pkg, fingerprints) ?: return null
        return websiteOf(cached.domains, cached.expiresAt, nowMillis(), pageHosts)
    }

    internal fun websiteOf(domains: List<String>, expiresAt: Long, now: Long, pageHosts: List<String>): String? {
        if (expiresAt <= now) return null
        val domain = domains.firstOrNull() ?: return null
        return if (pageHosts.all { isOwnPage(it, domain) }) "https://$domain" else null
    }

    /**
     * Whether a field at `origin` is on one of the app's own screens, and not on another site's page
     * in the app's in-app browser. `domains` are the app's verified ones.
     */
    internal fun isOwnScreen(domains: List<String>, origin: WebOrigin?): Boolean {
        // Only the app itself can show a page from its files.
        if (origin == null || origin.scheme == "file") return true
        val host = origin.site?.lowercase() ?: return false
        return host == LOCALHOST || domains.any { isOwnPage(host, it) }
    }

    // A hybrid app's own screens are pages on localhost.
    private const val LOCALHOST = "localhost"

    private fun isOwnPage(host: String, domain: String): Boolean =
        host == LOCALHOST || host == domain || host.endsWith(".$domain")

    /**
     * Whether `rpId`'s assetlinks.json grants this app (package + one of `fingerprints`) its
     * credentials, so the app may use that site's passkeys. BLOCKING on a cache miss (one fetch),
     * so call it off the main thread. Only a grant is cached: a failed fetch must not lock an app
     * out for a week, and the certs are in the key so a re-signed package can't reuse one.
     */
    fun appMayUseRpId(context: Context, pkg: String, fingerprints: Set<String>, rpId: String): Boolean {
        if (fingerprints.isEmpty()) return false
        val domain = rpId.lowercase()
        val prefs = context.getSharedPreferences(RP_PREFS, Context.MODE_PRIVATE)
        val key = "$pkg|$domain|${certKey(fingerprints)}"
        if (prefs.getLong(key, 0L) > nowMillis()) return true
        val granted = try { verifyAssociation(domain, pkg, fingerprints) } catch (e: Exception) { false }
        if (!granted) return false
        prefs.edit().putLong(key, nowMillis() + TTL_MS).apply()
        return true
    }

    /** Reverse-DNS candidate domain(s) for a package (com.github.android -> github.com). Only a
     * HINT: each is confirmed against its own assetlinks.json before it is trusted. Exposed for
     * tests. */
    internal fun candidateDomains(pkg: String): List<String> {
        val parts = pkg.split('.').filter { it.isNotEmpty() }
        if (parts.size < 2) return emptyList()
        return listOf("${parts[1]}.${parts[0]}".lowercase())
    }

    /** Whether any `statements` (already parsed) grant `pkg`, signed by one of `appFingerprints`, a
     * login relation for android_app. Pure and default-deny; the security-critical decision.
     * Exposed for tests. */
    internal fun grants(
        statements: List<AssetStatement>,
        pkg: String,
        appFingerprints: Set<String>,
    ): Boolean {
        if (appFingerprints.isEmpty()) return false
        val app = appFingerprints.map { normalizeFingerprint(it) }.toSet()
        return statements.any { st ->
            st.namespace == "android_app" &&
                st.packageName == pkg &&
                st.relations.any { it in ACCEPTED_RELATIONS } &&
                st.certFingerprints.any { normalizeFingerprint(it) in app }
        }
    }

    private fun normalizeFingerprint(s: String): String = s.trim().uppercase()

    // ---- background refresh (I/O) ----

    private fun refreshAsync(context: Context, pkg: String, fingerprints: Set<String>) {
        if ((retryAt[pkg] ?: 0L) > nowMillis()) return
        if (!refreshing.add(pkg)) return
        val appContext = context.applicationContext
        Thread {
            try {
                val verified =
                    if (fingerprints.isEmpty()) {
                        emptyList()
                    } else {
                        candidateDomains(pkg).filter { domain -> verifyAssociation(domain, pkg, fingerprints) }
                    }
                writeCache(appContext, pkg, fingerprints, verified, nowMillis() + TTL_MS)
            } catch (e: Exception) {
                retryAt[pkg] = nowMillis() + RETRY_MS
                Log.w(BrambleAutofill.LOG_TAG, "DAL refresh failed for $pkg", e)
            } finally {
                refreshing.remove(pkg)
            }
        }
            .apply { isDaemon = true }
            .start()
    }

    /** Throws when the site gave no answer; false is the site not vouching for the app. */
    private fun verifyAssociation(domain: String, pkg: String, appFingerprints: Set<String>): Boolean {
        val body = fetch("https://$domain/.well-known/assetlinks.json") ?: return false
        return grants(parseStatements(body), pkg, appFingerprints)
    }

    /** Parse an assetlinks.json body into statements (org.json; device-side). Malformed input
     * yields an empty list, so it fails closed. */
    private fun parseStatements(json: String): List<AssetStatement> =
        try {
            val arr = JSONArray(json)
            (0 until arr.length()).mapNotNull { i ->
                val s = arr.optJSONObject(i) ?: return@mapNotNull null
                val target = s.optJSONObject("target") ?: return@mapNotNull null
                val relations = s.optJSONArray("relation").toStringList()
                val certs = target.optJSONArray("sha256_cert_fingerprints").toStringList()
                AssetStatement(
                    relations = relations,
                    namespace = target.optString("namespace"),
                    packageName = target.optString("package_name"),
                    certFingerprints = certs,
                )
            }
        } catch (e: Exception) {
            emptyList()
        }

    private fun JSONArray?.toStringList(): List<String> {
        if (this == null) return emptyList()
        return (0 until length()).map { optString(it) }
    }

    /** The body, or null when the site has none to give. Throws when it couldn't be asked. */
    private fun fetch(urlStr: String): String? {
        var conn: HttpsURLConnection? = null
        return try {
            val url = URL(urlStr)
            if (!url.protocol.equals("https", ignoreCase = true)) return null
            // SSRF hardening (B3): the host is derived from the caller's OWN package name, but its DNS
            // is attacker-controllable, so refuse an IP literal, a bare (non-registrable) hostname, or a
            // host that resolves to a private / loopback / link-local address (e.g. the cloud metadata
            // endpoint 169.254.169.254). The response is never exfiltrated, so this is defense in depth;
            // a resolve-then-connect (DNS-rebinding) gap remains, acceptable given the low impact.
            if (!isPublicHost(url.host)) return null
            conn =
                (url.openConnection() as HttpsURLConnection).apply {
                    connectTimeout = CONNECT_TIMEOUT_MS
                    readTimeout = READ_TIMEOUT_MS
                    // assetlinks.json must live at the exact well-known URL; do not chase a redirect
                    // to another location.
                    instanceFollowRedirects = false
                    requestMethod = "GET"
                }
            val status = conn.responseCode
            if (noAnswer(status)) throw IOException("HTTP $status")
            if (status != 200) return null
            conn.inputStream.use { input ->
                val buf = ByteArray(MAX_BODY_BYTES)
                var total = 0
                while (total < MAX_BODY_BYTES) {
                    val n = input.read(buf, total, MAX_BODY_BYTES - total)
                    if (n < 0) break
                    total += n
                }
                String(buf, 0, total, Charsets.UTF_8)
            }
        } finally {
            conn?.disconnect()
        }
    }

    /** A server that is failing or busy, rather than one with no such file. */
    internal fun noAnswer(status: Int): Boolean = status >= 500 || status == 408 || status == 429

    /** A host we will fetch assetlinks.json from: a dotted domain name (not an IP literal, not a bare
     * hostname) whose DNS resolves entirely to global (public) addresses. Throws when it doesn't
     * resolve. Does the DNS lookup, so it
     * is called on the background refresh thread. Exposed for tests. */
    internal fun isPublicHost(host: String): Boolean {
        if (host.isEmpty() || !host.contains('.')) return false // require a registrable domain
        if (isIpLiteral(host)) return false
        val addrs = InetAddress.getAllByName(host)
        return addrs.isNotEmpty() && addrs.all { isGlobalAddress(it) }
    }

    /** True for an IPv4/IPv6 address literal; we only fetch named domains, never a raw IP. Test-exposed. */
    internal fun isIpLiteral(host: String): Boolean {
        if (host.contains(':')) return true // IPv6
        val octets = host.split('.')
        return octets.size == 4 &&
            octets.all {
                val n = it.toIntOrNull()
                n != null && n in 0..255
            }
    }

    /** False for loopback / any-local / link-local / private (RFC1918 + CGNAT 100.64/10) /
     * unique-local-v6 (fc00::/7) / multicast; true otherwise. Test-exposed. */
    internal fun isGlobalAddress(addr: InetAddress): Boolean {
        if (addr.isLoopbackAddress ||
            addr.isAnyLocalAddress ||
            addr.isLinkLocalAddress ||
            addr.isSiteLocalAddress ||
            addr.isMulticastAddress
        ) {
            return false
        }
        val b = addr.address
        if (b.size == 16 && (b[0].toInt() and 0xfe) == 0xfc) return false // fc00::/7 unique-local v6
        if (b.size == 4 && (b[0].toInt() and 0xff) == 100 && (b[1].toInt() and 0xff) in 64..127) {
            return false // 100.64.0.0/10 CGNAT
        }
        return true
    }

    // ---- cache (SharedPreferences: survives the short-lived :autofill process) ----

    internal data class CacheEntry(val domains: List<String>, val expiresAt: Long)

    // Value format: "<expiresAtMillis>|<domain1>,<domain2>" (domains may be empty).
    // "expiry|domains|certs". The certs keep a re-signed package from using the real app's answer; a
    // row an older build wrote has none, and is asked again.
    private fun readCache(context: Context, pkg: String, fingerprints: Set<String>): CacheEntry? =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(pkg, null)
            ?.let { parseCache(it, fingerprints) }

    internal fun parseCache(raw: String, fingerprints: Set<String>): CacheEntry? {
        val parts = raw.split('|')
        if (parts.size != 3 || fingerprints.isEmpty() || parts[2] != certKey(fingerprints)) return null
        val expiresAt = parts[0].toLongOrNull() ?: return null
        return CacheEntry(parts[1].split(',').filter { it.isNotEmpty() }, expiresAt)
    }

    internal fun formatCache(fingerprints: Set<String>, domains: List<String>, expiresAt: Long): String =
        "$expiresAt|${domains.joinToString(",")}|${certKey(fingerprints)}"

    private fun certKey(fingerprints: Set<String>): String =
        fingerprints.map { normalizeFingerprint(it) }.sorted().joinToString(",")

    private fun writeCache(context: Context, pkg: String, fingerprints: Set<String>, domains: List<String>, expiresAt: Long) {
        context
            .getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString(pkg, formatCache(fingerprints, domains, expiresAt))
            .apply()
    }

    private fun nowMillis(): Long = System.currentTimeMillis()
}
