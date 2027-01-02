package app.bramble.mobile

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

// Host-JVM tests for who keeps a vault's key in the :autofill process's core, over a fake core. The
// fill path reads vaults off the main thread while a screen has some open, so neither may close one
// the other still uses, and none may stay open after both.
class CoreSessionTest {

    private class FakeCore : CoreSession.Core {
        val keys = ConcurrentHashMap<String, String>()

        override fun unlock(vekB64: String, vaultId: String?) {
            if (vekB64 == "bad") throw IllegalStateException("not a key")
            keys[vaultId.orEmpty()] = vekB64
        }

        override fun export(vaultId: String?): String = checkNotNull(keys[vaultId.orEmpty()])

        override fun close(vaultId: String?) {
            keys.remove(vaultId.orEmpty())
        }
    }

    private val core = FakeCore()

    // CoreSession counts for the process, so a test that failed midway must not leave its count behind.
    @After
    fun releaseAll() = listOf("a", "b", null).forEach { id -> repeat(3) { CoreSession.release(id, core) } }

    @Test
    fun `a vault borrowed for a read is closed after it`() {
        assertEquals("key-a", CoreSession.borrow("key-a", "a", core) { core.export("a") })
        assertTrue(core.keys.isEmpty())
    }

    @Test
    fun `it is closed even when the read fails`() {
        try {
            CoreSession.borrow("key-a", "a", core) { throw IllegalStateException("decrypt failed") }
            fail("the read's failure should propagate")
        } catch (e: IllegalStateException) {
            assertEquals("decrypt failed", e.message)
        }
        assertTrue(core.keys.isEmpty())
    }

    @Test
    fun `a key that doesn't open leaves nothing held`() {
        try {
            CoreSession.hold("bad", "a", core)
            fail("a bad key should throw")
        } catch (e: IllegalStateException) {
            // As the core does.
        }
        CoreSession.hold("key-a", "a", core)
        CoreSession.release("a", core)
        assertTrue(core.keys.isEmpty())
    }

    @Test
    fun `a read leaves open what a screen has open`() {
        CoreSession.hold("key-a", "a", core)
        CoreSession.borrow("key-a", "a", core) { }
        assertEquals(setOf("a"), core.keys.keys)
        CoreSession.release("a", core)
        assertTrue(core.keys.isEmpty())
    }

    @Test
    fun `closing one vault leaves the others`() {
        CoreSession.hold("key-a", "a", core)
        CoreSession.hold("key-b", "b", core)
        CoreSession.release("a", core)
        assertEquals(mapOf("b" to "key-b"), core.keys.toMap())
        CoreSession.release("a", core)
        assertEquals("a second release is nobody's", setOf("b"), core.keys.keys)
    }

    @Test
    fun `a screen that finishes during a read doesn't close the vault under it`() {
        CoreSession.hold("key-a", "a", core)
        val inside = CountDownLatch(1)
        val finished = CountDownLatch(1)
        val read = Thread {
            CoreSession.borrow("key-a", "a", core) {
                inside.countDown()
                assertTrue(finished.await(5, TimeUnit.SECONDS))
                assertTrue("still open for the read", core.keys.containsKey("a"))
            }
        }
        var failed: Throwable? = null
        read.setUncaughtExceptionHandler { _, e -> failed = e }
        read.start()
        assertTrue(inside.await(5, TimeUnit.SECONDS))
        CoreSession.release("a", core)
        finished.countDown()
        read.join(5_000)
        failed?.let { throw it }
        assertFalse(core.keys.containsKey("a"))
    }

    @Test
    fun `the key a password unlock leaves is taken, and the vault closed`() {
        core.unlock("key-a", "a")
        assertEquals("key-a", CoreSession.takeKey("a", core))
        assertTrue(core.keys.isEmpty())
    }

    @Test
    fun `taking it leaves the vault open for a screen that has it`() {
        CoreSession.hold("key-a", "a", core)
        core.unlock("key-a", "a")
        assertEquals("key-a", CoreSession.takeKey("a", core))
        assertEquals(setOf("a"), core.keys.keys)
    }
}
