package app.bramble.mobile

import android.content.Context
import android.os.Build
import android.view.autofill.AutofillManager

/** Bramble's own screens hold the master password and every secret, so the phone's autofill service must
 * never be sent them. Android 16 sends fields marked not important for autofill all the same, web view
 * or native. A view that finds no autofill manager sends nothing. */
object OwnScreens {
    /** Whether a screen's getSystemService answers null for `service`. */
    @JvmStatic
    fun hides(context: Context, service: String): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            service == context.getSystemServiceName(AutofillManager::class.java)
}
