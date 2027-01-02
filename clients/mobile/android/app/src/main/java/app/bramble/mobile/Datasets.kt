package app.bramble.mobile

import android.content.Context
import android.content.res.Configuration
import android.os.Build
import android.service.autofill.Dataset
import android.service.autofill.InlinePresentation
import android.view.autofill.AutofillId
import android.view.autofill.AutofillValue
import android.widget.RemoteViews
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import androidx.core.graphics.ColorUtils

// Builds the dropdown presentations and the filled Dataset for a login. Shared by the
// service (unlocked direct fills) and the unlock Activity (the value returned from
// dataset-level authentication, which the framework applies directly). Username + the live
// TOTP code fill their fields (a code split over boxes, one character each); the password fills its own.
@RequiresApi(Build.VERSION_CODES.O)
object Datasets {

    /** A dropdown row: icon + title + subtitle. */
    fun presentation(context: Context, title: String, subtitle: String): RemoteViews {
        val views = RemoteViews(context.packageName, R.layout.autofill_dataset)
        views.setTextViewText(R.id.autofill_title, title)
        views.setTextViewText(R.id.autofill_subtitle, subtitle)
        return views
    }

    /** A login's dropdown row. Where several vaults are open, `vault` is the one it is in: named in the
     * second line, its tint behind the row. */
    fun presentation(context: Context, login: AutofillLogin, vault: OpenVault?): RemoteViews {
        val views = presentation(context, login.displayTitle(context), secondLine(login, vault))
        if (vault != null) {
            val dark = context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
            val page = ContextCompat.getColor(context, R.color.bramble_af_background)
            views.setInt(R.id.autofill_row, "setBackgroundColor", ColorUtils.compositeColors(Tint.wash(vault.color, dark), page))
            views.setTextColor(R.id.autofill_subtitle, Tint.quiet(dark))
        }
        return views
    }

    /** The username, after its vault's name where several are open: first, so a narrow row keeps it. */
    fun secondLine(login: AutofillLogin, vault: OpenVault?): String =
        listOfNotNull(vault?.name, login.username).filter { it.isNotEmpty() }.joinToString(" · ")

    /** Fill a login into the form's fields (username, password, and the live TOTP code); null when it has nothing for them.
     * `vault` is as in [presentation]. */
    @Suppress("DEPRECATION")
    fun fillDataset(
        context: Context,
        login: AutofillLogin,
        usernameIds: List<AutofillId>,
        passwordIds: List<AutofillId>,
        otpIds: List<AutofillId>,
        nowMillis: Long,
        inline: InlinePresentation? = null,
        vault: OpenVault? = null,
    ): Dataset? {
        if (!canFill(login, usernameIds.isNotEmpty(), passwordIds.isNotEmpty(), otpIds.isNotEmpty(), nowMillis)) return null
        val pres = presentation(context, login, vault)
        val builder = Dataset.Builder(pres)
        fun put(id: AutofillId, value: String) {
            if (inline != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                builder.setValue(id, AutofillValue.forText(value), pres, inline)
            } else {
                builder.setValue(id, AutofillValue.forText(value))
            }
        }
        if (login.username.isNotEmpty()) for (id in usernameIds) put(id, login.username)
        for (id in passwordIds) put(id, login.password)
        if (otpIds.isNotEmpty()) {
            Totp.generate(login.totp, nowMillis)?.let { code ->
                otpIds.zip(codeValues(code, otpIds.size)).forEach { (id, value) -> put(id, value) }
            }
        }
        return builder.build()
    }

    /** What each of a code's [fields] fields gets: one character each when there is a box per character, else all of it. */
    fun codeValues(code: String, fields: Int): List<String> =
        if (fields == code.length) code.map { it.toString() } else List(fields) { code }

    /** Whether [fillDataset] has a value for any of the form's fields; Dataset.Builder.build() throws on none. */
    fun canFill(login: AutofillLogin, hasUsername: Boolean, hasPassword: Boolean, hasOtp: Boolean, nowMillis: Long): Boolean =
        hasPassword ||
            (hasUsername && login.username.isNotEmpty()) ||
            (hasOtp && Totp.generate(login.totp, nowMillis) != null)
}

fun AutofillLogin.displayTitle(context: Context): String =
    name.ifEmpty { username.ifEmpty { context.getString(R.string.af_no_name) } }
