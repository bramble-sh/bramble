package app.bramble.mobile

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// Cleartext is allowed to a Yggdrasil address (200::/7) and nowhere else.
class YggdrasilCleartextTest {

    @Test
    fun yggdrasilAddressesTakeCleartext() {
        for (url in listOf(
            "ws://[200::1]:7400/",
            "ws://[203:5ab7:e02f:dc29:4d7b:65b2:4edc:a11c]:7400/?token=t",
            "http://[300:1:2::3]:7401/health",
            "HTTP://[3ff:ffff::1]/",
        )) {
            assertTrue(url, YggdrasilCleartext.allows(url))
        }
    }

    @Test
    fun everyOtherHostNeedsTls() {
        for (url in listOf(
            "ws://relay.example/",
            "http://nas.lan/",
            "ws://192.168.1.10:7400/",
            "http://[::1]:7400/",
            "http://[2001:db8::1]/",
            "http://[400::1]/",
            "http://[1ff::1]/",
            "http://[fe80::1]/",
            "http://200.1.2.3/",
            "http://[::ffff:200.1.2.3]/",
        )) {
            assertFalse(url, YggdrasilCleartext.allows(url))
        }
    }

    @Test
    fun tlsIsAlwaysAllowed() {
        assertTrue(YggdrasilCleartext.allows("https://relay.example/"))
        assertTrue(YggdrasilCleartext.allows("wss://[2001:db8::1]/"))
    }

    @Test
    fun aNameIsNeverResolved() {
        // A name that resolves into 200::/7 is still a name: DNS vouches for nothing.
        assertFalse(YggdrasilCleartext.isYggdrasil("relay.ygg"))
        assertFalse(YggdrasilCleartext.isYggdrasil("localhost"))
    }
}
