package app.bramble.mobile

import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.ByteArrayOutputStream

// The apps a login is linked to (#438): one's name and icon for the login's details, and opening
// it. Asked about one package at a time, and only what the manifest's <queries> already covers:
// an app with a launcher icon. Anything else reads as not installed.
@CapacitorPlugin(name = "LinkedApps")
class LinkedAppsPlugin : Plugin() {
    @PluginMethod
    fun get(call: PluginCall) {
        val pkg = call.getString("package") ?: return call.reject("package is required")
        val pm = context.packageManager
        val app = JSObject()
        if (pm.getLaunchIntentForPackage(pkg) != null) {
            try {
                val info = pm.getApplicationInfo(pkg, 0)
                app.put("name", pm.getApplicationLabel(info).toString().ifEmpty { pkg })
                app.put("icon", iconPng(pm, pkg))
            } catch (_: Exception) {
                // Uninstalled in between, or an icon that can't be drawn. Uncaught, a plugin's
                // exception ends the app.
            }
        }
        call.resolve(app)
    }

    @PluginMethod
    fun open(call: PluginCall) {
        val pkg = call.getString("package") ?: return call.reject("package is required")
        val intent = context.packageManager.getLaunchIntentForPackage(pkg)
            ?: return call.reject("not installed")
        try {
            activity.startActivity(intent)
            call.resolve()
        } catch (e: RuntimeException) {
            // Gone since, or an activity it doesn't let others start.
            call.reject("couldn't open the app", e)
        }
    }

    private fun iconPng(pm: PackageManager, pkg: String): String {
        val icon = pm.getApplicationIcon(pkg)
        val bitmap = Bitmap.createBitmap(ICON_PX, ICON_PX, Bitmap.Config.ARGB_8888)
        icon.setBounds(0, 0, ICON_PX, ICON_PX)
        icon.draw(Canvas(bitmap))
        val png = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.PNG, 100, png)
        return Base64.encodeToString(png.toByteArray(), Base64.NO_WRAP)
    }

    private companion object {
        // 20dp at the largest text size and screen density still has a pixel for each.
        const val ICON_PX = 144
    }
}
