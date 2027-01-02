package app.bramble.mobile

import android.app.Dialog
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.os.Build
import android.text.Editable
import android.text.InputType
import android.text.TextUtils
import android.text.TextWatcher
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.Window
import android.view.autofill.AutofillId
import android.view.autofill.AutofillManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.BaseAdapter
import android.widget.LinearLayout
import android.widget.ListView
import android.widget.ScrollView
import android.widget.TextView
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat

// The autofill unlock + searchable credential list. Launched by the service's dataset-level
// authentication. The auth-first unlock (biometric / master password) is the shared
// BrambleUnlockActivity; once a vault is open this reads the logins of every open one and renders
// the searchable list, returning the chosen Dataset which the framework fills directly. The
// Android peer of the iOS CredentialProviderViewController list. See docs/mobile-port.md and
// docs/multiple-vaults.md ("Autofill from every open vault").
@RequiresApi(Build.VERSION_CODES.O)
class AutofillUnlockActivity : BrambleUnlockActivity() {

    companion object {
        const val EXTRA_USERNAME_IDS = "app.bramble.autofill.USERNAME_IDS"
        const val EXTRA_PASSWORD_IDS = "app.bramble.autofill.PASSWORD_IDS"
        const val EXTRA_OTP_IDS = "app.bramble.autofill.OTP_IDS"
        const val EXTRA_HOSTS = "app.bramble.autofill.HOSTS"
        const val EXTRA_PAGE_HOSTS = "app.bramble.autofill.PAGE_HOSTS"
        const val EXTRA_LABEL = "app.bramble.autofill.LABEL"
        const val EXTRA_SHOW_ALL = "app.bramble.autofill.SHOW_ALL"

        const val EXTRA_MATCH_PACKAGE = "app.bramble.autofill.MATCH_PACKAGE"
        const val EXTRA_CALLER_CERTS = "app.bramble.autofill.CALLER_CERTS"
        const val EXTRA_ASSOC_URI = "app.bramble.autofill.ASSOC_URI"
        const val EXTRA_ASSOC_LABEL = "app.bramble.autofill.ASSOC_LABEL"
        const val EXTRA_PAGE_IN_APP = "app.bramble.autofill.PAGE_IN_APP"
    }

    private lateinit var usernameIds: List<AutofillId>
    private lateinit var passwordIds: List<AutofillId>
    private lateinit var otpIds: List<AutofillId>
    private lateinit var hosts: List<String>
    private var label: String = ""
    private var showAll: Boolean = false
    private var pageHosts: List<String> = emptyList()
    private var matchPackage: String? = null
    private var callerCerts: Set<String> = emptySet()
    private var assocUri: String? = null
    private var assocLabel: String? = null
    private var pageInApp: String? = null

    /** The open vaults, the one used last first. */
    private var open: List<OpenVault> = emptyList()

    /** What is typed in the list's search, kept while another vault is unlocked for it. */
    private var query = ""

    /** What follows an unlock asked for from New login; otherwise the list. */
    private var afterUnlock: (() -> Unit)? = null

    override fun onPrepare() {
        usernameIds = parcelableIds(EXTRA_USERNAME_IDS)
        passwordIds = parcelableIds(EXTRA_PASSWORD_IDS)
        otpIds = parcelableIds(EXTRA_OTP_IDS)
        hosts = intent.getStringArrayListExtra(EXTRA_HOSTS) ?: emptyList()
        pageHosts = intent.getStringArrayListExtra(EXTRA_PAGE_HOSTS) ?: emptyList()
        label = intent.getStringExtra(EXTRA_LABEL) ?: ""
        showAll = intent.getBooleanExtra(EXTRA_SHOW_ALL, false)
        matchPackage = intent.getStringExtra(EXTRA_MATCH_PACKAGE)
        callerCerts = intent.getStringArrayListExtra(EXTRA_CALLER_CERTS)?.toSet() ?: emptySet()
        assocUri = intent.getStringExtra(EXTRA_ASSOC_URI)
        assocLabel = intent.getStringExtra(EXTRA_ASSOC_LABEL)
        pageInApp = intent.getStringExtra(EXTRA_PAGE_IN_APP)
    }

    override fun opensEveryVault() = true

    // Opened by the base; decrypt their logins off the main thread, then show the list.
    override fun onOpened(ids: List<String?>) = background({ ids.mapNotNull { read(it) } }) { opened ->
        open = opened + if (several) open.filter { vault -> opened.none { it.id == vault.id } } else emptyList()
        val next = afterUnlock ?: ::showList
        when {
            opened.isEmpty() -> showUnlockError(getString(R.string.af_err_load_logins))
            else -> next()
        }
    }

    private fun read(id: String?): OpenVault? = try {
        val logins = sortedByTitle(VaultReader.readLogins(this, id)) { it.displayTitle(this) }
        VaultReader.openVault(this, id, logins, VaultReader.offered(logins, hosts, matchPackage, callerCerts, pageInApp))
    } catch (e: Exception) {
        null
    }

    override fun onUnlockCancelled() {
        setResult(RESULT_CANCELED)
    }

    @Suppress("DEPRECATION")
    private fun parcelableIds(key: String): List<AutofillId> =
        intent.getParcelableArrayListExtra(key) ?: emptyList()

    // --- credential list ---

    private fun showList() {
        afterUnlock = null
        // One vault's list is in its colour and named over the title. With more open, each group is.
        val only = open.singleOrNull()
        tint(only?.id)
        val outer = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }

        only?.let { vaultTag(it.id, onPick = if (several) null else ::switchVault) }?.let { tag ->
            outer.addView(tag, LinearLayout.LayoutParams(WRAP, WRAP).apply {
                marginStart = dp(20)
                marginEnd = dp(20)
                topMargin = dp(16)
            })
        }
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(20), if (outer.childCount > 0) dp(10) else dp(16), dp(20), dp(12))
        }
        header.addView(glyph(26))
        header.addView(TextView(this).apply {
            text = getString(R.string.app_name)
            setTextColor(color(R.color.bramble_af_foreground))
            rowHeading(19f)
            titleFace()
            fromRowStart()
            setPaddingRelative(dp(10), 0, 0, 0)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        })
        header.addView(textButton(getString(R.string.af_cancel)) { cancelUnlock() })
        outer.addView(header)
        outer.addView(hairline())

        val search = EditText(this).apply {
            hint = getString(R.string.af_search_logins)
            setHintTextColor(color(R.color.bramble_af_muted))
            setTextColor(color(R.color.bramble_af_foreground))
            typeface = BrambleType.body(this@AutofillUnlockActivity)
            inputType = InputType.TYPE_CLASS_TEXT
            // The app's search: a pill.
            background = fieldBox(pill = true)
            setPadding(dp(18), dp(11), dp(18), dp(11))
            setText(query)
            setSelection(query.length)
        }
        val searchWrap = FrameLayout(this).apply { setPadding(dp(20), dp(12), dp(20), dp(4)) }
        searchWrap.addView(search)
        outer.addView(searchWrap)

        // A recycling list: building a row per login at once (thousands, rebuilt per keystroke)
        // is what got the iOS peer killed at its memory cap.
        val adapter = RowsAdapter()
        val list = ListView(this).apply {
            divider = null
            dividerHeight = 0
            selector = ColorDrawable(Color.TRANSPARENT)
            setPadding(dp(20), 0, dp(20), dp(24))
            clipToPadding = false
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f)
            this.adapter = adapter
        }
        outer.addView(list)

        adapter.show(query)
        search.addTextChangedListener(object : TextWatcher {
            override fun afterTextChanged(s: Editable?) {
                query = s?.toString() ?: ""
                adapter.show(query)
                list.setSelection(0)
            }
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
        })
        show(outer)
    }

    private inner class RowsAdapter : BaseAdapter() {
        private var rows: List<PickerRow> = emptyList()
        private var query = ""

        fun show(query: String) {
            this.query = query
            // Only a form with a password field has somewhere to put a new login's password.
            rows = pickerRows(open, closed, showAll, label.isNotEmpty(), searchTokens(query), canCreate = passwordIds.isNotEmpty())
            notifyDataSetChanged()
        }

        override fun getCount() = rows.size
        override fun getItem(position: Int) = rows[position]
        override fun getItemId(position: Int) = position.toLong()
        override fun getViewTypeCount() = 6
        override fun getItemViewType(position: Int) = when (rows[position]) {
            is PickerRow.Section -> 0
            is PickerRow.Login -> 1
            is PickerRow.Empty -> 2
            PickerRow.NewLogin -> 3
            is PickerRow.VaultName -> 4
            is PickerRow.Unlock -> 5
        }
        // Rows take their own taps; the list itself has nothing to select.
        override fun areAllItemsEnabled() = false
        override fun isEnabled(position: Int) = false

        override fun getView(position: Int, convertView: View?, parent: ViewGroup): View =
            when (val r = rows[position]) {
                is PickerRow.Section -> ((convertView as? TextView) ?: sectionLabel("")).apply { text = sectionText(r.kind) }
                is PickerRow.Empty -> ((convertView as? TextView) ?: emptyLabel("")).apply {
                    text = if (r.kind == EmptyKind.NO_LOGINS) getString(R.string.af_empty_no_logins)
                    else getString(R.string.af_empty_no_match, query)
                }
                is PickerRow.Login -> (convertView ?: row()).also { bindRow(it, r) }
                PickerRow.NewLogin -> convertView ?: newLoginRow()
                is PickerRow.VaultName -> (convertView ?: vaultNameRow()).also { bindVaultName(it, open[r.vault]) }
                is PickerRow.Unlock -> (convertView ?: row()).also { bindUnlock(it, r) }
            }
    }

    private fun sectionText(kind: SectionKind): String = when (kind) {
        SectionKind.MATCHES ->
            if (label.isNotEmpty()) getString(R.string.af_section_for, label) else getString(R.string.af_section_matches)
        SectionKind.OTHER_LOGINS -> getString(R.string.af_section_other_logins)
        SectionKind.NO_MATCHES -> getString(R.string.af_section_no_matches, label)
        SectionKind.ALL_LOGINS -> getString(R.string.af_section_logins_count, open.sumOf { it.logins.size })
    }

    private class RowViews(val row: View, val line: Drawable, val chip: TextView, val title: TextView, val username: TextView)

    /** The app's list row: a round tile in the entry's own colour, the name over its username,
     * and a hairline under it from where the text starts. */
    private fun row(): View {
        // The tile grows at half the text's rate, as the app's icons do.
        val chipSize = (dp(38) * (1 + (resources.configuration.fontScale - 1) / 2)).toInt()
        val line = hairlineBelow(chipSize + dp(12))
        val rowView = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = line
            foreground = ripple(null)
            setPadding(0, dp(10), 0, dp(10))
            isClickable = true
        }
        val chip = TextView(this).apply {
            textSize = 12f
            gravity = Gravity.CENTER
            typeface = BrambleType.body(this@AutofillUnlockActivity, 600)
            layoutParams = LinearLayout.LayoutParams(chipSize, chipSize).apply { marginEnd = dp(12) }
        }
        rowView.addView(chip)
        val texts = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val title = TextView(this).apply {
            setTextColor(color(R.color.bramble_af_foreground))
            textSize = 16f
            typeface = BrambleType.body(this@AutofillUnlockActivity, 600)
            oneLineUnlessLarge()
            fromRowStart()
        }
        val username = TextView(this).apply {
            setTextColor(color(R.color.bramble_af_muted))
            textSize = 14f
            typeface = BrambleType.body(this@AutofillUnlockActivity)
            oneLineUnlessLarge()
            fromRowStart()
        }
        texts.addView(title)
        texts.addView(username)
        rowView.addView(texts)
        return wrapRow(rowView).apply { tag = RowViews(rowView, line, chip, title, username) }
    }

    /** A 1dp line along a view's bottom, from `start` in. */
    private fun hairlineBelow(start: Int) = LayerDrawable(
        arrayOf(ColorDrawable(color(R.color.bramble_af_border))),
    ).apply {
        setLayerGravity(0, Gravity.BOTTOM)
        setLayerHeight(0, dp(1))
        setLayerInsetStart(0, start)
    }

    /** The line under a sheet's header. */
    private fun hairline() = View(this).apply {
        setBackgroundColor(color(R.color.bramble_af_border))
        layoutParams = LinearLayout.LayoutParams(MATCH, dp(1))
    }

    /** One line with an ellipsis at the default text size; above it, the whole name, wrapped, as
     * the app shows it (docs/display-accessibility.md). */
    private fun TextView.oneLineUnlessLarge() {
        if (textLarge) return
        maxLines = 1
        ellipsize = TextUtils.TruncateAt.END
    }

    /** At the row's start whatever script it is in: a Latin name is beside its icon in Arabic too. */
    private fun TextView.fromRowStart() {
        textAlignment = View.TEXT_ALIGNMENT_VIEW_START
    }

    private fun bindRow(view: View, row: PickerRow.Login) {
        val v = view.tag as RowViews
        val login = row.login
        val vault = row.vault?.let { open[it] }
        onWash(view, vault, last = row.last)
        // The group's end has no line under it: the tint ends there.
        v.row.background = if (vault != null && row.last) null else v.line
        v.username.setTextColor(if (vault != null) Tint.quiet(dark) else color(R.color.bramble_af_muted))
        val title = login.displayTitle(this)
        val (fill, ink) = EntryTile.colors(title, dark)
        v.chip.background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(fill)
        }
        v.chip.setTextColor(ink)
        v.chip.text = initials(title)
        v.title.text = title
        v.username.text = login.username
        v.username.visibility = if (login.username.isNotEmpty()) View.VISIBLE else View.GONE
        v.row.setOnClickListener { complete(login) }
    }

    /** A vault's name and rows on its tint, drawn a row at a time as one panel. */
    private fun onWash(view: View, vault: OpenVault?, first: Boolean = false, last: Boolean = false) {
        view.background = vault?.let {
            val top = if (first) dp(16).toFloat() else 0f
            val bottom = if (last) dp(16).toFloat() else 0f
            GradientDrawable().apply {
                setColor(Tint.wash(it.color, dark))
                cornerRadii = floatArrayOf(top, top, top, top, bottom, bottom, bottom, bottom)
            }
        }
        val side = if (vault != null) dp(12) else 0
        view.setPadding(side, 0, side, 0)
    }

    /** A vault's name over its rows, a little apart from what is above it. */
    private fun vaultNameRow(): View = FrameLayout(this).apply {
        setPadding(0, dp(10), 0, 0)
        addView(wrapRow(TextView(this@AutofillUnlockActivity).apply {
            typeface = BrambleType.body(this@AutofillUnlockActivity, 600)
            textSize = 13f
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            fromRowStart()
            setPadding(0, dp(12), 0, dp(2))
            ViewCompat.setAccessibilityHeading(this, true)
        }))
    }

    private fun bindVaultName(view: View, vault: OpenVault) {
        val panel = (view as ViewGroup).getChildAt(0) as ViewGroup
        onWash(panel, vault, first = true)
        (panel.getChildAt(0) as TextView).apply {
            text = vault.name
            setTextColor(Tint.ink(vault.color, dark))
        }
    }

    /** A closed vault's row: unlocks it, so its logins join the rest. */
    private fun bindUnlock(view: View, row: PickerRow.Unlock) {
        val v = view.tag as RowViews
        v.chip.background = LayerDrawable(
            arrayOf(
                pill(color(R.color.bramble_af_fill), Color.TRANSPARENT),
                ContextCompat.getDrawable(this, R.drawable.ic_lock)!!.mutate()
                    .apply { setTint(Tint.ink(VaultReader.vaultColor(this@AutofillUnlockActivity, row.vaultId), dark)) },
            ),
        ).apply {
            setLayerGravity(1, Gravity.CENTER)
            setLayerSize(1, dp(18), dp(18))
        }
        v.chip.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        v.title.text = getString(R.string.af_unlock_named, row.name)
        v.username.visibility = View.GONE
        v.row.setOnClickListener { unlockVault(row.vaultId, back = ::showList) }
    }

    private fun newLoginRow(): View {
        val rowView = row()
        val v = rowView.tag as RowViews
        // As the app's "Create new vault" row: a dashed round tile, the words beside it.
        v.chip.background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.TRANSPARENT)
            setStroke(dp(1), color(R.color.bramble_af_field_border), dp(3).toFloat(), dp(3).toFloat())
        }
        v.chip.setTextColor(color(R.color.bramble_af_muted))
        v.chip.text = "+"
        v.chip.textSize = 20f
        v.chip.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        v.title.text = getString(R.string.af_new_login)
        v.username.visibility = View.GONE
        v.row.setOnClickListener { showNewLogin() }
        return rowView
    }

    // --- new login ---

    // A sign-up form: make the login here, fill it, and leave it for the app to save. The password
    // starts generated; the name and site come from the page (or the app) asking. It goes to `vaultId`,
    // to begin with the open vault most likely meant, and what is typed is kept when another is chosen.
    private fun showNewLogin(
        typed: Typed = Typed(pageInApp?.ifEmpty { null } ?: assocLabel ?: label, "", PasswordGenerator.generate()),
        vaultId: String? = vaultForNew(open)?.id,
    ) {
        afterUnlock = null
        tint(vaultId)
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(16), dp(20), dp(24))
        }
        val name = field(typed.name, InputType.TYPE_CLASS_TEXT)
        val username = field(typed.username, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS)
        val password = field(
            typed.password,
            InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD,
        ).apply { typeface = Typeface.MONOSPACE }
        vaultTag(vaultId) { chosen ->
            val now = Typed(name.text.toString(), username.text.toString(), password.text.toString())
            when {
                chosen == vaultId -> Unit
                open.any { it.id == chosen } -> showNewLogin(now, chosen)
                else -> {
                    afterUnlock = { showNewLogin(now, chosen) }
                    unlockVault(chosen, back = { showNewLogin(now, vaultId) })
                }
            }
        }?.let { col.addView(it, LinearLayout.LayoutParams(WRAP, WRAP).apply { bottomMargin = dp(10) }) }
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, 0, 0, dp(12))
        }
        header.addView(TextView(this).apply {
            text = getString(R.string.af_new_login)
            setTextColor(color(R.color.bramble_af_foreground))
            rowHeading(19f)
            titleFace()
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        })
        header.addView(textButton(getString(R.string.af_cancel)) { showList() })
        col.addView(header)

        col.addView(labelled(R.string.af_new_name, name))
        col.addView(labelled(R.string.af_new_username, username))
        col.addView(labelled(R.string.af_new_password, password))
        col.addView(textButton(getString(R.string.af_new_generate)) {
            password.setText(PasswordGenerator.generate())
        }.apply { layoutParams = LinearLayout.LayoutParams(WRAP, WRAP).apply { gravity = Gravity.END } })

        val error = TextView(this).apply {
            setTextColor(color(R.color.bramble_af_destructive))
            typeface = BrambleType.body(this@AutofillUnlockActivity)
            textSize = 13f
            setPadding(0, 0, 0, dp(10))
            visibility = View.GONE
        }
        col.addView(error)
        col.addView(filledButton(getString(R.string.af_new_save)) {
            val pw = password.text.toString()
            if (pw.isEmpty()) {
                error.text = getString(R.string.af_err_new_password)
                error.visibility = View.VISIBLE
                return@filledButton
            }
            saveNewLogin(vaultId, name.text.toString().trim(), username.text.toString().trim(), pw) {
                error.text = getString(R.string.af_err_new_save)
                error.visibility = View.VISIBLE
            }
        })
        show(ScrollView(this).apply { addView(col) })
        username.requestFocus()
    }

    /** What is in New login's fields. */
    private class Typed(val name: String, val username: String, val password: String)

    // Queue it for the app first: a password filled into the site but saved nowhere would lock the
    // user out of the account they are making. Only then fill.
    private fun saveNewLogin(vaultId: String?, name: String, username: String, password: String, onError: () -> Unit) {
        try {
            // matchPackage is null for a browser: its page is the site already.
            val website = DigitalAssetLinks.websiteToSaveFor(this, matchPackage, pageHosts)
            PendingLogin.write(this, vaultId, name, assocUri ?: "", website, username, password)
        } catch (e: Exception) {
            onError()
            return
        }
        finishWithDataset(AutofillLogin("pending:new", name, username, password, null, emptyList(), vaultId = vaultId))
    }

    private fun field(value: String, type: Int) = EditText(this).apply {
        setTextColor(color(R.color.bramble_af_foreground))
        typeface = BrambleType.body(this@AutofillUnlockActivity)
        inputType = type
        background = fieldBox()
        setPadding(dp(16), dp(12), dp(16), dp(12))
        setText(value)
    }

    private fun complete(login: AutofillLogin) {
        // Not one the app hasn't saved yet: there is no entry to add the site to.
        val saved = !login.id.startsWith("pending:")
        val link = if (saved) VaultReader.linkToOffer(login, hosts, matchPackage, callerCerts, pageInApp) else null
        val (uri, name) = when (link) {
            VaultReader.Link.CALLER -> assocUri to assocLabel
            VaultReader.Link.PAGE_IN_APP -> "https://$pageInApp" to pageInApp
            null -> null to null
        }
        if (uri != null) showAssociationPrompt(login, uri, name ?: uri) else finishWithDataset(login)
    }

    private fun showAssociationPrompt(login: AutofillLogin, uri: String, label: String) {
        val message = getString(
            if (VaultReader.appIdsOf(listOf(uri)).isNotEmpty()) R.string.af_assoc_message_app else R.string.af_assoc_message_web,
            label,
            login.displayTitle(this),
        )
        val dialog = Dialog(this)
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE)
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(22), dp(22), dp(22), dp(16))
            // The app's dialog: round, its title in Nunito, a black pill and the other choice in words.
            background = roundedFill(color(R.color.bramble_af_card), color(R.color.bramble_af_border), 26)
        }
        // The vault it changes.
        vaultTag(login.vaultId)?.let { card.addView(it, LinearLayout.LayoutParams(WRAP, WRAP).apply { bottomMargin = dp(10) }) }
        card.addView(TextView(this).apply {
            text = getString(R.string.af_assoc_title)
            setTextColor(color(R.color.bramble_af_foreground))
            heading(19f)
            titleFace()
            setPadding(0, 0, 0, dp(8))
        })
        card.addView(TextView(this).apply {
            text = message
            setTextColor(color(R.color.bramble_af_muted))
            typeface = BrambleType.body(this@AutofillUnlockActivity)
            textSize = 15f
            setPadding(0, 0, 0, dp(18))
        })
        card.addView(filledButton(getString(R.string.af_assoc_save)) {
            dialog.dismiss()
            login.vaultId?.let { vaultId ->
                try {
                    PendingAssociation.write(this, login.id, uri, vaultId, label)
                } catch (e: Exception) {
                    // The fill survives a failed save.
                }
            }
            finishWithDataset(login)
        })
        card.addView(spacer(dp(6)))
        card.addView(textButton(getString(R.string.af_assoc_just)) {
            dialog.dismiss()
            finishWithDataset(login)
        }.apply { layoutParams = LinearLayout.LayoutParams(MATCH, WRAP) })
        val wrap = FrameLayout(this).apply {
            setPadding(dp(24), 0, dp(24), 0)
            addView(card)
        }
        dialog.setContentView(wrap)
        dialog.window?.apply {
            setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
            setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        }
        dialog.setOnCancelListener { finishWithDataset(login) }
        dialog.show()
    }

    private fun finishWithDataset(login: AutofillLogin) {
        // Nothing to put in this form (a code-only page and a login without a TOTP key): fill nothing.
        val now = System.currentTimeMillis()
        val dataset = Datasets.fillDataset(this, login, usernameIds, passwordIds, otpIds, now)
            ?: return cancelUnlock()
        used(login.vaultId)
        // "Copy 2FA codes when filling" (#99), on the path that unlocked first.
        if (TotpCopy.enabled(this, login.vaultId)) Totp.generate(login.totp, now)?.let { TotpCopy.copy(this, it) }
        val result = android.content.Intent().putExtra(AutofillManager.EXTRA_AUTHENTICATION_RESULT, dataset)
        setResult(RESULT_OK, result)
        finishCore()
    }

    private fun sectionLabel(text: String) = TextView(this).apply {
        this.text = text
        setTextColor(color(R.color.bramble_af_muted))
        typeface = BrambleType.body(this@AutofillUnlockActivity)
        textSize = 13f
        setPadding(0, dp(16), 0, dp(4))
    }

    private fun emptyLabel(text: String) = TextView(this).apply {
        this.text = text
        setTextColor(color(R.color.bramble_af_muted))
        typeface = BrambleType.body(this@AutofillUnlockActivity)
        textSize = 13f
        gravity = Gravity.CENTER
        setPadding(dp(8), dp(40), dp(8), dp(40))
    }

    private fun wrapRow(view: View): View = FrameLayout(this).apply {
        addView(view)
    }
}

/** A to Z by title, ignoring case and accents (#112: it was vault order, newest last). */
internal fun sortedByTitle(logins: List<AutofillLogin>, title: (AutofillLogin) -> String): List<AutofillLogin> {
    val collator = java.text.Collator.getInstance().apply { strength = java.text.Collator.PRIMARY }
    return logins.sortedWith { a, b -> collator.compare(title(a), title(b)) }
}

/** Split a query into lowercased tokens, as the main app's `queryTokens` does. */
internal fun searchTokens(q: String): List<String> =
    q.lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }

/**
 * Every token must appear somewhere in the entry, matching the main app's search rather than
 * the single-substring test this used to do: "acme staging" found nothing, because no one
 * field contains that string. One joined haystack (not per-field) so the tokens may land in
 * different fields, which is what makes a name plus a domain work as a query.
 */
internal fun AutofillLogin.matchesQuery(tokens: List<String>): Boolean {
    val haystack = "$name $username ${hostnames.joinToString(" ")}".lowercase()
    return tokens.all { haystack.contains(it) }
}

/** Two letters for an entry's tile, as the browser's autofill menu draws them
 * (clients/extension content/html/dropdown-item.ts): the first and last words' first letters, a
 * word's leading punctuation skipped ("GitHub (work)" is GW), else a single word's first two.
 * Letters are whole graphemes, so an emoji stays one. */
internal fun initials(s: String): String {
    val suffixes = setOf("jr", "jr.", "sr", "sr.", "ii", "iii", "iv", "v")
    val leadingPunctuation = Regex("^\\p{P}+")
    val words = s.trim().split(Regex("\\s+")).map { it.replace(leadingPunctuation, "") }.filter { it.isNotEmpty() }
    val significant = words.filter { it.lowercase() !in suffixes }
    val first = significant.firstOrNull() ?: words.firstOrNull() ?: return s.trim().take(2).uppercase()
    fun graphemes(word: String, count: Int): String {
        val breaks = java.text.BreakIterator.getCharacterInstance().apply { setText(word) }
        var end = 0
        repeat(count) {
            val next = breaks.next()
            if (next != java.text.BreakIterator.DONE) end = next
        }
        return word.substring(0, end)
    }
    val two = if (significant.size > 1) graphemes(first, 1) + graphemes(significant.last(), 1) else graphemes(first, 2)
    return two.uppercase()
}
