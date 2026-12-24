package app.bramble.mobile

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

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
}
