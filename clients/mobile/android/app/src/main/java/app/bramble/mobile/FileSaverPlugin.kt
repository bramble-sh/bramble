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
import java.util.concurrent.atomic.AtomicReference

// Copies a file the app wrote to cache (a decrypted attachment, or an export) to a place the
// user picks in the system save dialog. Android's share sheet has no reliable "save to device"
// target (#217).
@CapacitorPlugin(name = "FileSaver")
class FileSaverPlugin : Plugin() {

    // The call whose dialog is open, if any. One at a time: Capacitor hands each of a plugin's
    // activity results to its latest call, so a second dialog opened over the first would answer
    // both to the second call, and the first would never settle. A second tap before the first
    // dialog is up (the emergency code's Download has no busy state) saves nothing. Copies may
    // overlap: each has its own call.
    private val picking = AtomicReference<PluginCall?>(null)

    @PluginMethod
    fun saveAs(call: PluginCall) {
        val src = call.getString("srcPath")
        if (src == null || !File(src).isFile) {
            call.reject(NO_FILE)
            return
        }
        if (!picking.compareAndSet(null, call)) {
            call.resolve(JSObject().put("saved", false))
            return
        }
        val mime = call.getString("mime")?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mime)
            .putExtra(Intent.EXTRA_TITLE, call.getString("name") ?: "attachment")
        try {
            startActivityForResult(call, intent, "onPicked")
        } catch (e: RuntimeException) {
            // No dialog came up (nothing on this device offers one), so none will answer.
            picking.set(null)
            call.reject(e.message ?: e.toString())
        }
    }

    // Back on screen with a dialog unanswered: it never came up, as Android can refuse to start
    // one for an app in the background (a large backup takes a while to stage). A dialog that did
    // come up has answered by now, since onPicked comes before onResume. Nothing was saved, and
    // the call would otherwise never settle, nor would any later save be let through.
    override fun handleOnResume() {
        picking.getAndSet(null)?.resolve(JSObject().put("saved", false))
    }

    @ActivityCallback
    private fun onPicked(call: PluginCall, result: ActivityResult) {
        picking.set(null)
        val uri = result.data?.data
        val src = call.getString("srcPath")
        if (result.resultCode != Activity.RESULT_OK || uri == null || src == null) {
            call.resolve(JSObject().put("saved", false))
            return
        }
        // Opened here, before onResume tells the app it's back and a lock there can sweep the
        // cache: once open, the file reads to the end even if something deletes it.
        val source = runCatching { File(src).inputStream() }
        // Off the main thread: a backup or an attachment can be hundreds of MB. Answered once,
        // after the copy, so nothing that goes wrong in answering can undo a good copy.
        Thread {
            val failed = runCatching { copy(source, uri) }.exceptionOrNull()
            if (failed == null) {
                call.resolve(JSObject().put("saved", true))
            } else {
                call.reject(failed.message ?: failed.toString())
            }
        }.start()
    }

    // Copies the source over the document the user picked, which may be a file they already had.
    // A failure deletes that document only where doing so can't cost them anything (SaveTarget).
    private fun copy(source: Result<InputStream>, uri: Uri) {
        val prior = sizeOf(uri)
        var opened = false
        try {
            // A source that couldn't be opened fails here, before anything there is touched.
            source.getOrElse { throw IllegalStateException(NO_FILE, it) }.use { input ->
                val out = openForReplace(uri, prior) ?: throw IllegalStateException(CANT_WRITE)
                opened = true
                out.use { input.copyTo(it) }
            }
        } catch (e: Throwable) {
            if (SaveTarget.deleteAfterFailure(prior, opened)) {
                runCatching { DocumentsContract.deleteDocument(context.contentResolver, uri) }
            }
            throw e
        }
    }

    // What the document holds before anything is written: 0 for the one the dialog just made,
    // more for a file already there, null where the provider doesn't say.
    private fun sizeOf(uri: Uri): Long? = runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use {
            val column = it.getColumnIndex(OpenableColumns.SIZE)
            if (column >= 0 && it.moveToFirst() && !it.isNull(column)) it.getLong(column) else null
        }
    }.getOrNull()

    // The dialog also offers the files already there, to replace: last month's backup, say. Since
    // Android 10 "w" doesn't truncate, so a shorter file saved over a longer one would keep its
    // end, and look whole without being the file that was saved. "wt" truncates. A provider that
    // refuses it (Google Drive used to) gets "w" only where there is no end to keep (SaveTarget).
    private fun openForReplace(uri: Uri, prior: Long?): OutputStream? =
        try {
            context.contentResolver.openOutputStream(uri, "wt")
        } catch (e: Exception) {
            if (!SaveTarget.mayWriteUntruncated(prior)) throw IllegalStateException(CANT_WRITE, e)
            context.contentResolver.openOutputStream(uri, "w")
        }

    private companion object {
        const val NO_FILE = "No file to save"
        const val CANT_WRITE = "Couldn't write to that location"
    }
}

// What a save may do to the document picked in the dialog, which may be a file the user already
// had. Pure, so the host JVM tests it (FileSaverPluginTest).
internal object SaveTarget {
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
}
