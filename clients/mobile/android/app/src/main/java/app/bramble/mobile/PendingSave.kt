package app.bramble.mobile

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.UUID

// A captured sign-in waiting to be saved into the vault. The autofill service can't write
// the encrypted vault itself without re-implementing the entry/blob crypto (and risking
// corruption or sync drift), so it hands the credential to the main app, which saves it
// through its proven, audited entry-creation path. Each capture is its own small app-private
// file in a folder the webview reads (Directory.Data), named so a listing sorts by arrival, and
// renamed into place, so the app never reads half of one. The app opens an add-login form for
// each in turn and removes a capture's file once its form is open. See docs/mobile-port.md.
object PendingSave {
    const val DIR = "autofill_pending_saves"

    /** `url` is `https://<host>` for a verified browser, VaultReader.appUri for an app, else empty.
     * `website` is the site that vouches for that app, if one does. */
    fun write(context: Context, name: String, url: String, website: String?, username: String, password: String) {
        val now = System.currentTimeMillis()
        val json = JSONObject()
            .put("name", name)
            .put("url", url)
            .put("website", website) // null: left out
            .put("username", username)
            .put("password", password)
            .put("at", now)
        val dir = File(context.filesDir, DIR).apply { mkdirs() }
        val stem = "$now-${UUID.randomUUID()}"
        val tmp = File(dir, "$stem.tmp")
        tmp.writeText(json.toString())
        if (!tmp.renameTo(File(dir, "$stem.json"))) {
            tmp.delete()
            throw IOException("couldn't queue the captured sign-in")
        }
    }
}
