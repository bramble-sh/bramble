package app.bramble.mobile

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import java.io.IOException
import java.net.Inet6Address
import java.net.InetAddress
import java.net.Proxy
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient

/** A cleartext request refused before anything was sent. No [code] means a later try may work. */
internal class CleartextRefused(message: String, val code: String?) : IOException(message)

/**
 * Cleartext (http://, ws://) goes to this phone itself, or to a Yggdrasil address over Yggdrasil.
 *
 * A Yggdrasil address (200::/7) is derived from the node's key, so the overlay authenticates the
 * host and encrypts the link without TLS. That holds only inside the overlay: with Yggdrasil off,
 * the same address goes out over whatever network the phone is on, and anything there could answer
 * for it. So the request is bound to the Yggdrasil VPN's network, and refused when there is none.
 *
 * The network security config has to allow cleartext for this to work at all, since it cannot name
 * an address range; so this is where every other cleartext request is refused, with the code TLS
 * policy would have given (`https_required`, TransportRefusal in core).
 */
internal object YggdrasilCleartext {
    enum class Path { ANY, YGGDRASIL, REFUSED }

    /** [client] as it may be used for [url], bound to Yggdrasil's network if the URL needs it. */
    @Throws(CleartextRefused::class)
    fun clientFor(context: Context, client: OkHttpClient, url: String): OkHttpClient =
        when (pathFor(url)) {
            Path.ANY -> client
            Path.REFUSED -> throw CleartextRefused(
                "CLEARTEXT communication to this host is not permitted",
                "https_required",
            )
            Path.YGGDRASIL -> {
                val network = yggdrasilNetwork(context)
                    ?: throw CleartextRefused("Yggdrasil isn't running on this device", null)
                // No proxy: the Wi-Fi's own would be handed the request in the clear.
                client.newBuilder().socketFactory(network.socketFactory).proxy(Proxy.NO_PROXY).build()
            }
        }

    /** How [url] may be reached. */
    fun pathFor(url: String): Path {
        val parsed = url.replaceFirst(Regex("^ws", RegexOption.IGNORE_CASE), "http").toHttpUrlOrNull()
            ?: return Path.ANY // Not ours to judge: OkHttp rejects it with its own message.
        return when {
            parsed.isHttps || isLoopback(parsed.host) -> Path.ANY
            isYggdrasil(parsed.host) -> Path.YGGDRASIL
            else -> Path.REFUSED
        }
    }

    /** Whether [host] is an IPv6 literal in 200::/7. Never resolves a name. */
    fun isYggdrasil(host: String): Boolean = ipv6Literal(host)?.let(::inYggdrasil) == true

    /**
     * Whether a VPN with these addresses and routes (destination, prefix length) is Yggdrasil: it
     * has an address in 200::/7 and routes that range by name. A VPN that takes all traffic also
     * carries the range, but to its own provider.
     */
    fun isYggdrasilLink(addresses: List<InetAddress>, routes: List<Pair<InetAddress, Int>>): Boolean =
        addresses.any(::inYggdrasil) && routes.any { (to, length) -> length == 7 && inYggdrasil(to) }

    @Suppress("DEPRECATION") // allNetworks: the replacement is a callback, and this is asked per request.
    private fun yggdrasilNetwork(context: Context): Network? {
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return null
        return manager.allNetworks.firstOrNull { network ->
            val vpn = manager.getNetworkCapabilities(network)
                ?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
            val link = if (vpn) manager.getLinkProperties(network) else null
            link != null && isYggdrasilLink(
                link.linkAddresses.map { it.address },
                link.routes.map { it.destination.address to it.destination.prefixLength },
            )
        }
    }

    /** `localhost`, 127.0.0.0/8 or ::1, as Android 17 allows by default. */
    private fun isLoopback(host: String): Boolean {
        if (host == "localhost") return true
        val octets = host.split('.')
        if (octets.size == 4 && octets.all { it.toIntOrNull() in 0..255 }) return octets[0] == "127"
        return ipv6Literal(host)?.isLoopbackAddress == true
    }

    private fun inYggdrasil(address: InetAddress): Boolean =
        address is Inet6Address && (address.address[0].toInt() and 0xfe) == 0x02

    private fun ipv6Literal(host: String): InetAddress? {
        val literal = host.removePrefix("[").removeSuffix("]")
        if (!literal.contains(':') || !literal.all { it.isLetterOrDigit() || it == ':' || it == '.' }) {
            return null
        }
        return try {
            InetAddress.getByName(literal)
        } catch (e: Exception) {
            null
        }
    }
}
