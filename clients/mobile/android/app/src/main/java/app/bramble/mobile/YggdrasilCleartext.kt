package app.bramble.mobile

import java.net.Inet6Address
import java.net.InetAddress
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * Cleartext (http://, ws://) is allowed to a Yggdrasil address only.
 *
 * A Yggdrasil address (200::/7) is derived from the node's key, so the overlay authenticates the
 * host and encrypts the link without TLS, the way a browser treats localhost. The manifest has to
 * allow cleartext for this to work at all, since a network security config cannot name an address
 * range; so this is where every other cleartext request is refused, with the code TLS policy would
 * have given (`https_required`, TransportRefusal in core).
 */
internal object YggdrasilCleartext {
    /** Whether [url] may be fetched: TLS, or cleartext to a Yggdrasil address. */
    fun allows(url: String): Boolean {
        val parsed = url.replaceFirst(Regex("^ws", RegexOption.IGNORE_CASE), "http").toHttpUrlOrNull()
            ?: return true // Not ours to judge: OkHttp rejects it with its own message.
        return parsed.isHttps || isYggdrasil(parsed.host)
    }

    /** Whether [host] is an IPv6 literal in 200::/7. Never resolves a name. */
    fun isYggdrasil(host: String): Boolean {
        val literal = host.removePrefix("[").removeSuffix("]")
        if (!literal.contains(':') || !literal.all { it.isLetterOrDigit() || it == ':' || it == '.' }) {
            return false
        }
        val address = try {
            InetAddress.getByName(literal)
        } catch (e: Exception) {
            return false
        }
        if (address !is Inet6Address) return false
        return (address.address[0].toInt() and 0xfe) == 0x02
    }
}
