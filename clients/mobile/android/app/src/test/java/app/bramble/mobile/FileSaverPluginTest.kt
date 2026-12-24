package app.bramble.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

// What a save from the system save dialog may do to the document picked there, which may be a
// file the user already had: last month's backup, say. A failed save must never cost them it.
class FileSaverPluginTest {

    // Without truncation the end of a longer file outlives the save, and the file looks whole.
    @Test
    fun onlyAnEmptyDocumentIsWrittenWithoutTruncating() {
        assertTrue(SaveTarget.mayWriteUntruncated(priorSize = 0L))
        assertFalse(SaveTarget.mayWriteUntruncated(priorSize = 4096L))
        // A provider that doesn't say may be holding a file whose end would be kept.
        assertFalse(SaveTarget.mayWriteUntruncated(priorSize = null))
    }

    // The source gone, or the document refused: nothing was written, so a file there stays.
    @Test
    fun aSaveThatNeverWroteLeavesAFileThatHeldSomething() {
        assertFalse(SaveTarget.deleteAfterFailure(priorSize = 4096L, opened = false))
        assertFalse(SaveTarget.deleteAfterFailure(priorSize = null, opened = false))
    }

    // The document the dialog made for this save is empty, and would be left named like a backup.
    @Test
    fun aSaveThatNeverWroteDeletesAnEmptyDocument() {
        assertTrue(SaveTarget.deleteAfterFailure(priorSize = 0L, opened = false))
    }

    // Opening it truncated what it held, so all it can hold now is the start of the new file,
    // which would pass for a good copy until the day it was needed.
    @Test
    fun aSaveThatOpenedTheDocumentDeletesWhatItWrote() {
        assertTrue(SaveTarget.deleteAfterFailure(priorSize = 0L, opened = true))
        assertTrue(SaveTarget.deleteAfterFailure(priorSize = 4096L, opened = true))
        assertTrue(SaveTarget.deleteAfterFailure(priorSize = null, opened = true))
    }

    // "Empty" decides both rules above, and a provider's size column can be missing, or 0 for a
    // size it doesn't know. The file itself settles it then.
    @Test
    fun aSizeTheProviderReportsIsTakenAsItIs() {
        assertEquals(4096L, SaveTarget.priorSize(reported = 4096L) { throw AssertionError("not asked") })
    }

    @Test
    fun noSizeOrZeroIsCheckedAgainstTheFileItself() {
        // The document the dialog just made, from a provider that leaves the column out.
        assertEquals(0L, SaveTarget.priorSize(reported = null) { 0L })
        assertEquals(0L, SaveTarget.priorSize(reported = 0L) { 0L })
        // A file with something in it, from a provider that says nothing, or 0 for "don't know".
        assertEquals(4096L, SaveTarget.priorSize(reported = null) { 4096L })
        assertEquals(4096L, SaveTarget.priorSize(reported = 0L) { 4096L })
    }

    @Test
    fun aSizeNeitherCanTellIsUnknown() {
        // A pipe stats as -1; a provider may open no descriptor, or refuse to.
        assertNull(SaveTarget.priorSize(reported = 0L) { -1L })
        assertNull(SaveTarget.priorSize(reported = null) { -1L })
        assertNull(SaveTarget.priorSize(reported = 0L) { null })
        assertNull(SaveTarget.priorSize(reported = 0L) { throw SecurityException("Permission denial") })
    }

    // The source is opened before the document, and a source that's gone stops the save there.
    @Test
    fun aMissingSourceLeavesTheFileThereAsItWas() {
        for (doc in listOf(
            Doc(OLD, reported = OLD.length.toLong()),
            // A provider that says 0 for a file with something in it.
            Doc(OLD, reported = 0L),
            Doc(OLD, reported = null),
        )) {
            val e = assertThrows(IllegalStateException::class.java) { SaveTarget.save(gone(), doc) }
            assertEquals(SaveTarget.NO_FILE, e.message)
            assertEquals(emptyList<String>(), doc.opened)
            assertFalse(doc.deleted)
            assertEquals(OLD, doc.text)
        }
    }

    @Test
    fun aMissingSourceDeletesTheEmptyDocumentTheDialogMade() {
        for (doc in listOf(Doc("", reported = 0L), Doc("", reported = null))) {
            assertThrows(IllegalStateException::class.java) { SaveTarget.save(gone(), doc) }
            assertEquals(emptyList<String>(), doc.opened)
            assertTrue(doc.deleted)
        }
    }

    // "w" over a longer file keeps its end, so where "wt" is refused the save stops before a byte
    // is written, however the provider reports the size.
    @Test
    fun aRefusedTruncateOverAFileWithSomethingInItNeverOpensW() {
        for (doc in listOf(
            Doc(OLD, reported = OLD.length.toLong(), refusesTruncate = true),
            Doc(OLD, reported = 0L, refusesTruncate = true),
            Doc(OLD, reported = null, refusesTruncate = true),
            // Nothing says how long it is.
            Doc(OLD, reported = null, stat = -1L, refusesTruncate = true),
        )) {
            val e = assertThrows(IllegalStateException::class.java) { SaveTarget.save(source(NEW), doc) }
            assertEquals(SaveTarget.CANT_WRITE, e.message)
            assertEquals(listOf("wt"), doc.opened)
            assertFalse(doc.deleted)
            assertEquals(OLD, doc.text)
        }
    }

    // A provider that refuses "wt" and leaves the size column out still saves into a new document.
    @Test
    fun aRefusedTruncateWritesIntoTheEmptyDocumentTheDialogMade() {
        val doc = Doc("", reported = null, refusesTruncate = true)
        SaveTarget.save(source(NEW), doc)
        assertEquals(listOf("wt", "w"), doc.opened)
        assertEquals(NEW, doc.text)
    }

    @Test
    fun aSaveOverALongerFileLeavesOnlyTheNewOne() {
        val doc = Doc(OLD, reported = OLD.length.toLong())
        SaveTarget.save(source(NEW), doc)
        assertEquals(listOf("wt"), doc.opened)
        assertEquals(NEW, doc.text)
        assertFalse(doc.deleted)
    }

    @Test
    fun aCopyThatFailsPartWayDeletesWhatItWrote() {
        val doc = Doc(OLD, reported = OLD.length.toLong())
        assertThrows(IOException::class.java) { SaveTarget.save(Result.success(failsAfter(3)), doc) }
        assertTrue(doc.deleted)
    }

    // An answer from a dialog no save is waiting for any more: its call was settled as not
    // saved, and its source deleted. It copies nothing, and leaves a file the user had.
    @Test
    fun anAnswerNoSaveWaitsForCopiesNothing() {
        val had = Doc(OLD, reported = 0L)
        SaveTarget.discard(had)
        assertEquals(emptyList<String>(), had.opened)
        assertFalse(had.deleted)
        assertEquals(OLD, had.text)

        val made = Doc("", reported = null)
        SaveTarget.discard(made)
        assertEquals(emptyList<String>(), made.opened)
        assertTrue(made.deleted)
    }

    // One dialog at a time: Capacitor hands each of a plugin's results to the call that launched
    // last, so a second dialog would answer both to the second call.
    @Test
    fun aSecondSaveWhileADialogIsOpenIsRefusedOnceTheAppIsBack() {
        val dialogs = onScreen()
        assertEquals(SaveDialogs.Turn.Launch, dialogs.request("backup"))
        // Before the dialog is up, the app is still on screen to say so.
        assertEquals(SaveDialogs.Turn.Refused(SaveDialogs.Refusal.BUSY), dialogs.request("tap again"))
        dialogs.paused()
        // Under the dialog nobody would see it, and a toast would be gone by the time they did.
        assertEquals(SaveDialogs.Turn.Held, dialogs.request("attachment"))
        assertTrue(dialogs.answered("backup", restored = false))
        assertEquals(listOf("attachment" to SaveDialogs.Refusal.BUSY), dialogs.resumed())
        assertEquals(emptyList<Pair<String, SaveDialogs.Refusal>>(), dialogs.resumed())
        assertEquals(SaveDialogs.Turn.Launch, dialogs.request("attachment"))
    }

    // Android won't show a dialog for an app in the background, or shows it late, over whatever
    // the user is doing. Never launched, it can't turn up after the save was settled.
    @Test
    fun aSaveAskedForOffScreenIsRefusedOnceTheAppIsBackNotLaunched() {
        val dialogs = onScreen()
        dialogs.paused()
        assertEquals(SaveDialogs.Turn.Held, dialogs.request("backup"))
        assertEquals(listOf("backup" to SaveDialogs.Refusal.NOT_SHOWN), dialogs.resumed())
        assertEquals(SaveDialogs.Turn.Launch, dialogs.request("backup again"))
    }

    // Android answers a dialog before the app's onResume, so the return settles nothing it answered.
    @Test
    fun theReturnLeavesASaveItsDialogAnswered() {
        val dialogs = onScreen()
        dialogs.request("backup")
        dialogs.paused()
        assertTrue(dialogs.answered("backup", restored = false))
        assertEquals(emptyList<Pair<String, SaveDialogs.Refusal>>(), dialogs.resumed())
    }

    @Test
    fun aDialogStillUnansweredOnReturnIsSettledAndItsLateAnswerIsStale() {
        val dialogs = onScreen()
        dialogs.request("backup")
        dialogs.paused()
        assertEquals(listOf("backup" to SaveDialogs.Refusal.NOT_SHOWN), dialogs.resumed())
        assertFalse(dialogs.answered("backup", restored = false))
    }

    @Test
    fun aStaleAnswerLeavesANewerSaveItsGuard() {
        val dialogs = onScreen()
        dialogs.request("backup")
        dialogs.paused()
        dialogs.resumed()
        assertEquals(SaveDialogs.Turn.Launch, dialogs.request("attachment"))
        assertFalse(dialogs.answered("backup", restored = false))
        assertEquals(SaveDialogs.Turn.Refused(SaveDialogs.Refusal.BUSY), dialogs.request("code"))
        dialogs.paused()
        assertTrue(dialogs.answered("attachment", restored = false))
        assertEquals(emptyList<Pair<String, SaveDialogs.Refusal>>(), dialogs.resumed())
    }

    @Test
    fun anAnswerIsActedOnOnce() {
        val dialogs = onScreen()
        dialogs.request("backup")
        dialogs.paused()
        assertTrue(dialogs.answered("backup", restored = false))
        assertFalse(dialogs.answered("backup", restored = false))
    }

    // Killed with the dialog open, the app comes back to its answer with a call Capacitor kept,
    // which nothing has settled: the user chose to save, and the file is still in the cache.
    @Test
    fun aSaveFromBeforeTheAppWasKilledIsStillCopied() {
        val dialogs = SaveDialogs<String>()
        assertTrue(dialogs.answered("backup", restored = true))
        assertFalse(dialogs.answered("unknown", restored = false))
    }

    @Test
    fun aDialogThatCouldNotLaunchFreesTheGuard() {
        val dialogs = onScreen()
        assertEquals(SaveDialogs.Turn.Launch, dialogs.request("backup"))
        dialogs.launchFailed("backup")
        assertEquals(SaveDialogs.Turn.Launch, dialogs.request("backup again"))
        // Its answer, should one come anyway, goes nowhere.
        assertFalse(dialogs.answered("backup", restored = false))
    }

    private fun onScreen() = SaveDialogs<String>().also { it.resumed() }

    private companion object {
        const val OLD = "last month's backup, the longer one"
        const val NEW = "this month's"

        fun source(text: String): Result<InputStream> = Result.success(ByteArrayInputStream(text.toByteArray()))

        fun gone(): Result<InputStream> = Result.failure(FileNotFoundException("open failed: ENOENT"))

        fun failsAfter(bytes: Int) = object : InputStream() {
            var left = bytes
            override fun read(): Int = if (left-- > 0) 'x'.code else throw IOException("read failed: EIO")
        }
    }

    /** A document as its provider holds it, and what it was asked to do. */
    private class Doc(
        text: String,
        private val reported: Long?,
        private val stat: Long? = text.length.toLong(),
        private val refusesTruncate: Boolean = false,
    ) : PickedDocument {
        private var bytes = text.toByteArray()
        val text get() = String(bytes)
        val opened = mutableListOf<String>()
        var deleted = false

        override fun reportedSize() = reported

        override fun statSize() = stat

        override fun openOutput(mode: String): OutputStream {
            opened += mode
            if (mode == "wt" && refusesTruncate) throw UnsupportedOperationException("Unsupported mode: wt")
            return object : ByteArrayOutputStream() {
                override fun close() {
                    val written = toByteArray()
                    // "w" writes from the start and keeps whatever ran past the end of it.
                    bytes = if (mode == "wt") written else written + bytes.drop(written.size)
                }
            }
        }

        override fun delete() {
            deleted = true
        }
    }
}
