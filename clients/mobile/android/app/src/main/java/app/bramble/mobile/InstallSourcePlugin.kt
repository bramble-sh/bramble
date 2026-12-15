package app.bramble.mobile

import android.os.Build
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

// The app that installed Bramble, so an install F-Droid or Obtainium keeps current skips the
// update check. See docs/mobile-update-notice.md.
@CapacitorPlugin(name = "InstallSource")
class InstallSourcePlugin : Plugin() {
    @PluginMethod
    fun get(call: PluginCall) {
        val pm = context.packageManager
        val installer = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            pm.getInstallSourceInfo(context.packageName).installingPackageName
        } else {
            @Suppress("DEPRECATION")
            pm.getInstallerPackageName(context.packageName)
        }
        call.resolve(JSObject().put("installer", installer))
    }
}
