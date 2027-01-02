package app.bramble.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.atomic.AtomicInteger

// Host-JVM test for the count of master-password tries the app and the providers share.
class UnlockAttemptsTest {
    @get:Rule val dir = TemporaryFolder()

    private fun file() = File(dir.root, "unlock_attempts")

    /** Spends `n` tries at `now`, each allowed. */
    private fun fail(f: File, n: Int, now: Long) = repeat(n) { assertEquals(0L, UnlockAttempts.begin(f, now)) }

    @Test
    fun fiveTriesAreFreeThenEachWaitsLonger() {
        assertEquals(
            listOf(0L, 0L, 0L, 0L, 0L, 30_000L, 60_000L, 120_000L, 240_000L, 480_000L, 900_000L, 900_000L),
            (0..11).map { UnlockAttempts.waitAfter(it) },
        )
        assertEquals(900_000L, UnlockAttempts.waitAfter(1_000))
    }

    @Test
    fun theSixthTryWaitsUntilThirtySecondsAfterTheFifth() {
        val f = file()
        fail(f, 5, now = 1_000)
        assertEquals(30_000L, UnlockAttempts.begin(f, 1_000))
        assertEquals(10_000L, UnlockAttempts.begin(f, 21_000))
        assertEquals(0L, UnlockAttempts.begin(f, 31_000))
        // Counted, so the next waits a minute from then.
        assertEquals(60_000L, UnlockAttempts.begin(f, 31_000))
    }

    // Asking again while waiting must not push the wait further out or spend a try.
    @Test
    fun aRefusedTryChangesNothing() {
        val f = file()
        fail(f, 5, now = 0)
        val before = f.readText()
        repeat(3) { UnlockAttempts.begin(f, 5_000) }
        assertEquals(before, f.readText())
        assertEquals(0L, UnlockAttempts.begin(f, 30_000))
    }

    @Test
    fun aRightPasswordStartsTheCountOver() {
        val f = file()
        fail(f, 4, now = 0)
        assertEquals(UnlockAttempts.Try.Done(true), UnlockAttempts.attempt(f, 0) { true })
        fail(f, 5, now = 0)
        assertEquals(30_000L, UnlockAttempts.begin(f, 0))
    }

    @Test
    fun aWrongPasswordIsCounted() {
        val f = file()
        repeat(5) { assertEquals(UnlockAttempts.Try.Done(false), UnlockAttempts.attempt(f, 0) { false }) }
        assertEquals(UnlockAttempts.Try.Wait(30_000), UnlockAttempts.attempt(f, 0) { true })
    }

    // A vault several people open: one typed password is tried on each one's slot.
    @Test
    fun theSamePasswordOnAnotherSlotIsOneTry() {
        val f = file()
        fail(f, 4, now = 0)
        assertEquals(UnlockAttempts.Try.Done(false), UnlockAttempts.attempt(f, 0) { false })
        repeat(3) {
            assertEquals(UnlockAttempts.Try.Done(false), UnlockAttempts.attempt(f, 0, sameTry = true) { false })
        }
        assertEquals("5 0", f.readText())
        assertEquals(UnlockAttempts.Try.Done(true), UnlockAttempts.attempt(f, 0, sameTry = true) { true })
        fail(f, 5, now = 0)
    }

    // While waiting, no password is checked at all, not even the right one.
    @Test
    fun noCheckRunsWhileATryMustWait() {
        val f = file()
        fail(f, 5, now = 0)
        var ran = false
        assertEquals(UnlockAttempts.Try.Wait(20_000), UnlockAttempts.attempt(f, 10_000) { ran = true; true })
        assertFalse(ran)
    }

    // A check that throws (or a process killed midway) has still spent its try.
    @Test
    fun aCheckThatFailsStillCounts() {
        val f = file()
        assertThrows(IllegalStateException::class.java) {
            UnlockAttempts.attempt(f, 0) { throw IllegalStateException("core") }
        }
        assertEquals("1 0", f.readText())
    }

    // The monotonic clock restarts at boot: a stored time ahead of it means a restart.
    @Test
    fun aRestartEndsTheWaitButKeepsTheCount() {
        val f = file()
        fail(f, 5, now = 500_000)
        assertEquals(30_000L, UnlockAttempts.begin(f, 500_000))
        assertEquals(0L, UnlockAttempts.begin(f, 2_000))
        assertEquals(60_000L, UnlockAttempts.begin(f, 2_000))
    }

    @Test
    fun anUnreadableCountStartsOver() {
        val f = file()
        f.writeText("not a count")
        assertEquals(0L, UnlockAttempts.begin(f, 0))
        assertEquals("1 0", f.readText())
    }

    // Two screens trying at once each spend a try: none slips through uncounted.
    @Test
    fun triesAtOnceAreEachCounted() {
        val f = file()
        val allowed = AtomicInteger()
        val threads = (0 until 8).map {
            Thread { repeat(5) { if (UnlockAttempts.begin(f, 1_000) == 0L) allowed.incrementAndGet() } }
        }
        threads.forEach { it.start() }
        threads.forEach { it.join() }
        assertEquals(5, allowed.get())
        assertEquals("5 1000", f.readText())
    }
}
