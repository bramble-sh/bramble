package app.bramble.mobile

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.InputStream
import java.io.OutputStream

// Copies a file the app wrote to cache (a decrypted attachment, or an export) to a place the
// user picks in the system save dialog. Android's share sheet has no reliable "save to device"
// target (#217).
@CapacitorPlugin(name = "FileSaver")
class FileSaverPlugin : Plugin() {

    // Which save's dialog is open, and whether the app is on screen to open one. Main thread
    // only, where Android answers the dialog (onPicked) and calls handleOnResume/handleOnPause.
    private val dialogs = SaveDialogs<PluginCall>()

    @PluginMethod
    fun saveAs(call: PluginCall) {
        val src = call.getString("srcPath")
        if (src == null || !File(src).isFile) {
            call.reject(SaveTarget.NO_FILE)
            return
        }
        val mime = call.getString("mime")?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mime)
            .putExtra(Intent.EXTRA_TITLE, call.getString("name") ?: "attachment")
        // Decided and launched on the main thread, between lifecycle callbacks rather than across
        // one: from Capacitor's plugin thread the launch could land after the app's onResume had
        // already settled the call.
        activity.runOnUiThread { open(call, intent) }
    }

    private fun open(call: PluginCall, intent: Intent) {
        when (val turn = dialogs.request(call)) {
            SaveDialogs.Turn.Launch -> try {
                startActivityForResult(call, intent, "onPicked")
            } catch (e: RuntimeException) {
                // No dialog came up (nothing on this device offers one), so none will answer.
                dialogs.launchFailed(call)
                call.reject(e.message ?: e.toString())
            }
            is SaveDialogs.Turn.Refused -> refuse(call, turn.refusal)
            // Refused once the app is back on screen, in handleOnResume.
            SaveDialogs.Turn.Held -> Unit
        }
    }

    override fun handleOnResume() {
        super.handleOnResume()
        for ((call, refusal) in dialogs.resumed()) refuse(call, refusal)
    }

    override fun handleOnPause() {
        dialogs.paused()
        super.handleOnPause()
    }

    // A rejection, not `saved: false`, which every caller takes for the user backing out and
    // answers with silence. The code is for the app to say it in the user's language
    // (file-saver.ts).
    private fun refuse(call: PluginCall, refusal: SaveDialogs.Refusal) {
        call.reject(refusal.message, refusal.code)
    }

    // Capacitor hands the call that launched last, or after the app was killed with the dialog
    // open, the one it kept from before (dangling: nothing in JS waits for it any more).
    @ActivityCallback
    private fun onPicked(call: PluginCall?, result: ActivityResult) {
        val uri = result.data?.data?.takeIf { result.resultCode == Activity.RESULT_OK }
        val restored = call?.callbackId == PluginCall.CALLBACK_ID_DANGLING
        if (call == null || !dialogs.answered(call, restored)) {
            // An answer no save is waiting for: its call was settled when the app came back, and
            // its source deleted then. Nothing to copy, and the dialog may have made a document.
            if (uri != null) Thread { runCatching { SaveTarget.discard(PickedUri(uri)) } }.start()
            return
        }
        val src = call.getString("srcPath")
        if (uri == null || src == null) {
            call.resolve(JSObject().put("saved", false))
            return
        }
        // Opened here, before onResume tells the app it's back and a lock there can sweep the
        // cache: once open, the file reads to the end even if something deletes it.
        val source = runCatching { File(src).inputStream() }
        // Off the main thread: a backup or an attachment can be hundreds of MB. Answered once,
        // after the copy, so nothing that goes wrong in answering can undo a good copy.
        Thread {
            val failed = runCatching { SaveTarget.save(source, PickedUri(uri)) }.exceptionOrNull()
            if (failed == null) {
                call.resolve(JSObject().put("saved", true))
            } else {
                call.reject(failed.message ?: failed.toString())
            }
        }.start()
    }

    // The document picked in the dialog, through its provider.
    private inner class PickedUri(private val uri: Uri) : PickedDocument {
        private val resolver get() = context.contentResolver

        override fun reportedSize(): Long? =
            resolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use {
                val column = it.getColumnIndex(OpenableColumns.SIZE)
                if (column >= 0 && it.moveToFirst() && !it.isNull(column)) it.getLong(column) else null
            }

        override fun statSize(): Long? = resolver.openFileDescriptor(uri, "r")?.use { it.statSize }

        override fun openOutput(mode: String): OutputStream? = resolver.openOutputStream(uri, mode)

        override fun delete() {
            DocumentsContract.deleteDocument(resolver, uri)
        }
    }
}

/**
 * Which save may open the system save dialog, and when each call is answered. Pure, so the host
 * JVM tests it (FileSaverPluginTest). Main thread only, as the plugin uses it.
 *
 * One dialog at a time: Capacitor hands each of a plugin's results to the call that launched
 * last, so a second dialog over the first would answer both to the second call, and the first
 * would never settle. The copies may overlap: each answers its own call.
 *
 * A dialog is launched only while the app is on screen. Android won't start one for an app in the
 * background, or starts it late: by the time it came up, over whatever the user was doing, the
 * app could be back and the save settled as not saved.
 */
internal class SaveDialogs<C : Any> {

    /** Why a save's dialog didn't open, said as a rejection: `code` for the app to word it. */
    enum class Refusal(val code: String, val message: String) {
        /** Another save's dialog was open. */
        BUSY("SAVE_DIALOG_BUSY", "Another save dialog is still open."),

        /** The app wasn't on screen to open it, or Android never showed it. */
        NOT_SHOWN("SAVE_DIALOG_NOT_SHOWN", "The save dialog didn't open."),
    }

    sealed interface Turn {
        /** Launch this call's dialog. */
        data object Launch : Turn

        /** Refuse it now: the app is on screen to say so. */
        data class Refused(val refusal: Refusal) : Turn

        /** It's refused once the app is back on screen (resumed): said under a dialog, or in the
         * background, nobody would see it, and a toast would be gone by the time they did. */
        data object Held : Turn
    }

    /** The call whose dialog launched last, which every answer is handed. */
    private var launched: C? = null

    /** Its dialog has yet to answer, and its call to be settled. */
    private var awaiting = false

    private var onScreen = false

    private val held = mutableListOf<Pair<C, Refusal>>()

    fun request(call: C): Turn {
        val refusal = when {
            awaiting -> Refusal.BUSY
            !onScreen -> Refusal.NOT_SHOWN
            else -> {
                launched = call
                awaiting = true
                return Turn.Launch
            }
        }
        if (onScreen) return Turn.Refused(refusal)
        held += call to refusal
        return Turn.Held
    }

    /** The launch threw: no dialog is coming, and the plugin rejects the call itself. */
    fun launchFailed(call: C) {
        if (call === launched) awaiting = false
    }

    /**
     * The dialog answered, handing `call`. True: act on the answer, which settles the call. False:
     * nothing waits for it, as the call was settled already, or isn't this one's to settle. A
     * call `restored` after the app was killed with the dialog open is acted on: nothing settled
     * it, and the user chose to save.
     */
    fun answered(call: C, restored: Boolean): Boolean {
        if (restored) return true
        if (call !== launched || !awaiting) return false
        awaiting = false
        return true
    }

    fun paused() {
        onScreen = false
    }

    /**
     * Back on screen: every call to refuse now. Those held while the app was away, and one whose
     * dialog is still unanswered. Android answers a dialog before the onResume after it (and
     * Capacitor hands the answer on as it comes), so that dialog never came up, and the call
     * would otherwise never settle, nor would any later save be let through.
     */
    fun resumed(): List<Pair<C, Refusal>> {
        onScreen = true
        val refused = held.toMutableList()
        held.clear()
        val unanswered = launched
        if (awaiting && unanswered != null) {
            awaiting = false
            refused += unanswered to Refusal.NOT_SHOWN
        }
        return refused
    }
}

/** The document picked in the dialog, as a save sees it. A provider's in the plugin; the tests'
 * own in FileSaverPluginTest. Any of these may throw. */
internal interface PickedDocument {
    /** Its size column, where the provider fills one in. */
    fun reportedSize(): Long?

    /** The size a descriptor opened for reading stats: -1 for a pipe, null where none opens. */
    fun statSize(): Long?

    /** Opened for writing in `mode`. May throw for a mode the provider refuses. */
    fun openOutput(mode: String): OutputStream?

    fun delete()
}

// What a save may do to the document picked in the dialog, which may be a file the user already
// had. Pure, so the host JVM tests it (FileSaverPluginTest).
internal object SaveTarget {
    const val NO_FILE = "No file to save"
    const val CANT_WRITE = "Couldn't write to that location"

    /**
     * "wt" was refused, so "w", which doesn't truncate, only into a document known to be empty:
     * over anything longer, the end of the old file would outlive the save. Writing first and
     * truncating after isn't safe either: a provider that refuses "wt" may write through a pipe,
     * which can't be truncated, and by then the old file is overwritten. So anywhere else the
     * save is refused before a byte is written, and the file there stays as it was.
     */
    fun mayWriteUntruncated(priorSize: Long?): Boolean = priorSize == 0L

    /**
     * After a failed save, delete the document or leave it as it is. One never opened for writing
     * is left, as it may be a file the user had, unless it was empty: the one the dialog made for
     * this save is, and would stay behind under the file's name with nothing in it. One opened
     * goes. Opening it truncated what it held, so all it can hold now is the start of the new
     * file, which would pass for a good copy: a backup that fails only when it is restored. What
     * it held is gone either way, and the user had chosen to replace it.
     */
    fun deleteAfterFailure(priorSize: Long?, opened: Boolean): Boolean = opened || priorSize == 0L

    /**
     * What the document holds before anything is written, as both rules above take it: 0 for the
     * one the dialog just made, more for a file already there, null for unknown. A provider may
     * leave its size column out, or put 0 there for a size it doesn't know, which would pass a
     * file with something in it for empty. So below 1 the file itself is asked (`measure`, its
     * descriptor's size), and where it can't say either, as a pipe's -1 can't, it's unknown.
     */
    fun priorSize(reported: Long?, measure: () -> Long?): Long? {
        if (reported != null && reported > 0) return reported
        return runCatching(measure).getOrNull()?.takeIf { it >= 0 }
    }

    /**
     * Copies `source` over the document, which may be a file the user already had. A failure
     * deletes that document only where doing so can't cost them anything (deleteAfterFailure).
     */
    fun save(source: Result<InputStream>, doc: PickedDocument) {
        // Asked only once something needs it, which is before anything there is written.
        val prior by lazy { sizeOf(doc) }
        var opened = false
        try {
            // A source that couldn't be opened fails here, before anything there is touched.
            source.getOrElse { throw IllegalStateException(NO_FILE, it) }.use { input ->
                val out = openForReplace(doc) { prior } ?: throw IllegalStateException(CANT_WRITE)
                opened = true
                out.use { input.copyTo(it) }
            }
        } catch (e: Throwable) {
            // What it held matters only for one never opened: one opened goes whatever it held.
            if (opened || deleteAfterFailure(prior, opened = false)) runCatching { doc.delete() }
            throw e
        }
    }

    /** A dialog's answer that no save waits for: copy nothing, and delete only the empty document
     * the dialog made, never a file the user picked to replace. */
    fun discard(doc: PickedDocument) {
        if (deleteAfterFailure(sizeOf(doc), opened = false)) runCatching { doc.delete() }
    }

    private fun sizeOf(doc: PickedDocument): Long? =
        priorSize(runCatching { doc.reportedSize() }.getOrNull()) { doc.statSize() }

    // The dialog also offers the files already there, to replace: last month's backup, say. Since
    // Android 10 "w" doesn't truncate, so a shorter file saved over a longer one would keep its
    // end, and look whole without being the file that was saved. "wt" truncates. A provider that
    // refuses it (Google Drive used to) gets "w" only where there is no end to keep.
    private fun openForReplace(doc: PickedDocument, prior: () -> Long?): OutputStream? =
        try {
            doc.openOutput("wt")
        } catch (e: Exception) {
            if (!mayWriteUntruncated(prior())) throw IllegalStateException(CANT_WRITE, e)
            doc.openOutput("w")
        }
}
