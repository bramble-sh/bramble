package app.bramble.mobile

import android.content.Context
import android.os.SystemClock
import java.io.File

// Master-password tries, counted across the app and the autofill and passkey providers (another
// process), so neither unlock screen guesses faster than the other. Five tries are free; after
// that each waits, 30 s doubling to 15 min. A try is counted before Argon2 runs and cleared once
// one succeeds, so two screens at once each spend one and a try killed midway still counts.
// Waits run on the monotonic clock, which setting the time can't move. See docs/mobile-port.md.
object UnlockAttempts {
    private const val FILE = "unlock_attempts"
    private const val FREE = 5
    private const val FIRST_WAIT_MS = 30_000L
    private const val MAX_WAIT_MS = 15 * 60_000L

    /** How long the next try waits once `failures` tries have been counted. */
    fun waitAfter(failures: Int): Long {
        if (failures < FREE) return 0
        return minOf(MAX_WAIT_MS, FIRST_WAIT_MS shl minOf(failures - FREE, 10))
    }

    sealed interface Try {
        /** Not run: `ms` must pass first. */
        data class Wait(val ms: Long) : Try
        data class Done(val ok: Boolean) : Try
    }

    /** Runs the password `check` unless a try must wait first. A true result clears the count.
     * `sameTry` goes on with the one last let through, where a password is tried on several slots. */
    fun attempt(context: Context, sameTry: Boolean = false, check: () -> Boolean): Try =
        attempt(File(context.filesDir, FILE), SystemClock.elapsedRealtime(), sameTry, check)

    internal fun attempt(file: File, now: Long, sameTry: Boolean = false, check: () -> Boolean): Try {
        val wait = if (sameTry) 0 else begin(file, now)
        if (wait > 0) return Try.Wait(wait)
        val ok = check()
        if (ok) LockedFile.update(file) { null }
        return Try.Done(ok)
    }

    /** Counts a try, or returns the ms left before one may run. 0 = go ahead. */
    internal fun begin(file: File, now: Long): Long {
        var left = 0L
        LockedFile.update(file) { text ->
            val (failures, at) = parse(text)
            // A time ahead of the clock means the phone restarted since: no wait, the count stays.
            left = if (at > now) 0 else maxOf(0, waitAfter(failures) - (now - at))
            if (left > 0) text else "${failures + 1} $now"
        }
        return left
    }

    private fun parse(text: String?): Pair<Int, Long> {
        val parts = text?.trim()?.split(" ")
        val failures = parts?.getOrNull(0)?.toIntOrNull()
        val at = parts?.getOrNull(1)?.toLongOrNull()
        return if (failures == null || at == null || failures < 0) 0 to 0L else failures to at
    }
}
