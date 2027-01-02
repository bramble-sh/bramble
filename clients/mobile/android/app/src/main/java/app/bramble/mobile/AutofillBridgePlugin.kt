package app.bramble.mobile

import android.content.Context
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

// The app's side of the provider handoffs (EncryptedHandoff): the same drain methods as the iOS
// AutofillBridge, so encrypted-handoff.ts drives both platforms alike. Draining here rather than
// through the Filesystem plugin puts it under the provider's own lock. Besides `lock`, `opened`
// and `setSeveralVaults`, Android has no other AutofillBridge methods: its providers read the vault file directly.
@CapacitorPlugin(name = "AutofillBridge")
class AutofillBridgePlugin : Plugin() {
    @PluginMethod
    fun consumePendingPasskeys(call: PluginCall) = consume(call, PendingPasskey.FILE)

    @PluginMethod
    fun restorePendingPasskeys(call: PluginCall) = restore(call, PendingPasskey.FILE)

    @PluginMethod
    fun consumePendingAssociations(call: PluginCall) = consume(call, PendingAssociation.FILE)

    @PluginMethod
    fun restorePendingAssociations(call: PluginCall) = restore(call, PendingAssociation.FILE)

    // New logins stay queued until the app has saved them, so these read and remove rather than drain.
    @PluginMethod
    fun peekPendingLogins(call: PluginCall) {
        try {
            val pending = EncryptedHandoff.peek(context, PendingLogin.FILE)
            call.resolve(JSObject().put("pending", JSArray(pending.toString())))
        } catch (e: Exception) {
            call.reject(e.message ?: e.toString())
        }
    }

    @PluginMethod
    fun removePendingLogins(call: PluginCall) {
        try {
            val ivs = call.getArray("ivs")?.toList<String>()?.toSet() ?: emptySet()
            EncryptedHandoff.remove(context, PendingLogin.FILE, ivs)
            call.resolve()
        } catch (e: Exception) {
            call.reject(e.message ?: e.toString())
        }
    }

    // The vault the app just unlocked: the autofill screens start on it, unless they open another later.
    @PluginMethod
    fun opened(call: PluginCall) {
        val vaultId = call.getString("vaultId") ?: return call.reject("vaultId is required")
        // Written straight to disk, so the :autofill process reads it on its next request.
        val ok = context.getSharedPreferences(BrambleAutofill.APP_OPENED_PREFS, Context.MODE_PRIVATE).edit()
            .putString(BrambleAutofill.OPENED_VAULT, vaultId)
            .putLong(BrambleAutofill.OPENED_AT, System.currentTimeMillis())
            .commit()
        if (ok) call.resolve() else call.reject("couldn't record the vault")
    }

    // The app's flag, for the autofill screens (BrambleAutofill.severalVaults).
    @PluginMethod
    fun setSeveralVaults(call: PluginCall) {
        val ok = context.getSharedPreferences(BrambleAutofill.APP_OPENED_PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(BrambleAutofill.SEVERAL_VAULTS, call.getBoolean("on") ?: false)
            .commit()
        if (ok) call.resolve() else call.reject("couldn't record the setting")
    }

    @PluginMethod
    fun lock(call: PluginCall) {
        try {
            KeepUnlockedStore.lock(call.getString("vaultId"))
            call.resolve()
        } catch (e: Exception) {
            call.reject(e.message ?: e.toString())
        }
    }

    private fun consume(call: PluginCall, name: String) {
        try {
            val pending = EncryptedHandoff.take(context, name)
            call.resolve(JSObject().put("pending", JSArray(pending.toString())))
        } catch (e: Exception) {
            call.reject(e.message ?: e.toString())
        }
    }

    private fun restore(call: PluginCall, name: String) {
        try {
            EncryptedHandoff.restore(context, name, call.getArray("keep") ?: JSArray())
            call.resolve()
        } catch (e: Exception) {
            call.reject(e.message ?: e.toString())
        }
    }
}
