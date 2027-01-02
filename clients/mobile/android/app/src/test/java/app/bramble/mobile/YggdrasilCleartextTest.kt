package app.bramble.mobile

import app.bramble.mobile.YggdrasilCleartext.Path
import java.net.InetAddress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// Cleartext goes to a Yggdrasil address (200::/7) over Yggdrasil, to the phone itself, and nowhere else.
class YggdrasilCleartextTest {

    private fun ip(literal: String) = InetAddress.getByName(literal)

    @Test
    fun aYggdrasilAddressNeedsYggdrasilsNetwork() {
        for (url in listOf(
            "ws://[200::1]:7400/",
            "ws://[203:5ab7:e02f:dc29:4d7b:65b2:4edc:a11c]:7400/?token=t",
            "http://[300:1:2::3]:7401/health",
            "HTTP://[3ff:ffff::1]/",
        )) {
            assertEquals(url, Path.YGGDRASIL, YggdrasilCleartext.pathFor(url))
        }
    }

    @Test
    fun thePhoneItselfTakesCleartext() {
        for (url in listOf(
            "http://localhost:8080/dav/",
            "http://LOCALHOST/",
            "http://127.0.0.1:8080/",
            "http://127.1.2.3/",
            "http://[::1]:7400/",
        )) {
            assertEquals(url, Path.ANY, YggdrasilCleartext.pathFor(url))
        }
    }

    @Test
    fun everyOtherHostNeedsTls() {
        for (url in listOf(
            "ws://relay.example/",
            "http://nas.lan/",
            "http://localhost.example/",
            "http://127.0.0.1.example/",
            "http://127.0.0.999/",
            "ws://192.168.1.10:7400/",
            "http://[2001:db8::1]/",
            "http://[400::1]/",
            "http://[1ff::1]/",
            "http://[fe80::1]/",
            "http://200.1.2.3/",
            "http://[::ffff:200.1.2.3]/",
        )) {
            assertEquals(url, Path.REFUSED, YggdrasilCleartext.pathFor(url))
        }
    }

    @Test
    fun tlsIsAlwaysAllowed() {
        for (url in listOf("https://relay.example/", "wss://[2001:db8::1]/", "https://[200::1]/")) {
            assertEquals(url, Path.ANY, YggdrasilCleartext.pathFor(url))
        }
    }

    @Test
    fun aNameIsNeverResolved() {
        // A name that resolves into 200::/7 is still a name: DNS vouches for nothing.
        assertFalse(YggdrasilCleartext.isYggdrasil("relay.ygg"))
        assertFalse(YggdrasilCleartext.isYggdrasil("localhost"))
    }

    @Test
    fun yggdrasilsVpnIsKnownByItsAddressAndRoute() {
        // What yggdrasil-android sets up.
        assertTrue(
            YggdrasilCleartext.isYggdrasilLink(
                listOf(ip("203:5ab7::1")),
                listOf(ip("200::") to 7, ip("2000::") to 128),
            ),
        )
    }

    @Test
    fun anotherVpnIsNotYggdrasil() {
        val everything = listOf(ip("0.0.0.0") to 0, ip("::") to 0)
        assertFalse(YggdrasilCleartext.isYggdrasilLink(listOf(ip("10.0.0.2"), ip("fd00::2")), everything))
        // A provider that splits its default route can end up naming 200::/7.
        assertFalse(YggdrasilCleartext.isYggdrasilLink(listOf(ip("fd00::2")), listOf(ip("200::") to 7)))
        assertFalse(YggdrasilCleartext.isYggdrasilLink(listOf(ip("203:5ab7::1")), everything))
        assertFalse(YggdrasilCleartext.isYggdrasilLink(emptyList(), emptyList()))
    }
}
