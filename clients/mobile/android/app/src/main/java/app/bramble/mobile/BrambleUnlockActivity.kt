package app.bramble.mobile

import android.content.Context
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.text.format.DateUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import androidx.annotation.RequiresApi
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.PopupMenu
import androidx.core.widget.TextViewCompat
import uniffi.vault_crypto.exportVek
import uniffi.vault_crypto.isLocked
import uniffi.vault_crypto.lock
import uniffi.vault_crypto.unlockWithVek
import uniffi.vault_crypto.unwrapVekPassword

// Shared auth-first unlock screen for Bramble's out-of-process providers (the classic
// AutofillService AND the Credential Manager passkey provider). Renders the biometric +
// master-password unlock, loads the VEK into the shared Rust core, slides the keep-unlocked
// window, then hands control to the subclass via onVekReady. A live keep-unlocked session skips
// the screen entirely. Nothing about the vault is shown before unlock; if we did the unlocking
// we relock on finish so the decrypted core never leaks past this task. See docs/mobile-port.md.
@RequiresApi(Build.VERSION_CODES.O)
abstract class BrambleUnlockActivity : AppCompatActivity() {

    protected var coreWasLocked = true
        private set

    /** The VEK came from an unlock the user just performed (biometric or password): a user verification. */
    protected var unlockedNow = false
        private set

    /** The vault the screen has open: the one unlocked last (VaultReader.autofillVaultId) until the
     * person chooses another. */
    protected var vaultId: String? = null
        private set

    private lateinit var root: FrameLayout
    private var passwordField: EditText? = null
    private var errorView: TextView? = null
    private var busy = false

    /** Parse intent extras here (runs before the unlock flow, which may skip to onVekReady). */
    protected abstract fun onPrepare()

    /** VEK is loaded into the core and the keep-unlocked window saved; do the provider's work. */
    protected abstract fun onVekReady(vekB64: String)

    /** User cancelled / backed out. Set the provider-specific cancel result before finish. */
    protected abstract fun onUnlockCancelled()

    /** The user must be verified now, so a live keep-unlocked session doesn't count. Read after onPrepare. */
    protected open fun requiresFreshUnlock(): Boolean = false

    /** A vault the request has already chosen, which the screen keeps to. Read after onPrepare. */
    protected open fun pinnedVault(): String? = null

    // Settings' Text size, when it is a step rather than System (docs/display-accessibility.md).
    override fun attachBaseContext(newBase: Context) = super.attachBaseContext(TextSize.wrap(newBase))

    final override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ScreenCapture.apply(this)
        coreWasLocked = CoreSession.withLock { isLocked() }
        root = FrameLayout(this).apply {
            setBackgroundColor(color(R.color.bramble_af_background))
            fitsSystemWindows = true
            // This sheet IS the provider UI: its fields must never be autofill targets.
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        }
        setContentView(root)
        onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = cancelUnlock()
        })
        onPrepare()
        val pinned = pinnedVault()
        setVault(pinned ?: VaultReader.autofillVaultId(this))
        menu = if (pinned != null) emptyList() else VaultReader.menu(this)
        // A bridged one-shot VEK (e.g. the passkey list->sign handoff) or a live keep-unlocked
        // session skips the unlock screen entirely.
        open(bridgeSessionVek())
    }

    private fun open(bridged: String? = null) {
        val session = bridged ?: if (requiresFreshUnlock()) null else KeepUnlockedStore.load(this, vaultId)
        if (session != null) proceedWithVek(session, unlocked = false) else showUnlock()
    }

    private fun setVault(id: String?) {
        vaultId = id
        ink = Tint.ink(VaultReader.vaultColor(this, id), dark)
    }

    /** The vaults the screen can switch between, by name; empty when there's one, or it is pinned. */
    private var menu: List<Pair<String, String>> = emptyList()

    /** Open another vault: its live session, or its unlock screen. */
    protected fun switchVault(id: String) {
        if (busy || id == vaultId) return
        if (coreWasLocked) {
            try { CoreSession.withLock { lock() } } catch (e: Exception) { /* ignore */ }
        }
        setVault(id)
        passwordField = null
        errorView = null
        open()
    }

    /**
     * A VEK to proceed with silently, skipping the unlock screen - e.g. a one-shot handoff from an
     * earlier step of the same ceremony. Default none (subclasses opt in). Distinct from the
     * keep-unlocked session so it works regardless of the auto-lock window.
     */
    protected open fun bridgeSessionVek(): String? = null

    protected fun cancelUnlock() {
        onUnlockCancelled()
        finishCore()
    }

    // Relock if we did the unlocking, so the decrypted core never leaks past this task.
    protected fun finishCore() {
        if (coreWasLocked) {
            try { CoreSession.withLock { lock() } } catch (e: Exception) { /* ignore */ }
        }
        finish()
    }

    // --- unlock screen ---

    private fun showUnlock() {
        val outer = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        outer.addView(
            LinearLayout(this).apply {
                gravity = Gravity.END
                setPadding(dp(20), dp(8), dp(20), 0)
                addView(textButton(getString(R.string.af_cancel)) { cancelUnlock() })
            },
        )
        val scroll = ScrollView(this).apply { layoutParams = LinearLayout.LayoutParams(MATCH, 0, 1f) }
        // The app's unlock screen: the glyph, the vault's name in Nunito (a menu of the others when
        // there are several), what it asks for, then the form, with no card behind it.
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(16), dp(24), dp(24))
        }
        col.addView(glyph(64), centered())
        col.addView(vaultTitle(), centered().apply { topMargin = dp(14) })
        col.addView(TextView(this).apply {
            text = getString(R.string.af_unlock_subtitle)
            setTextColor(color(R.color.bramble_af_muted))
            typeface = BrambleType.body(this@BrambleUnlockActivity)
            textSize = 16f
            gravity = Gravity.CENTER
            setPadding(0, dp(4), 0, dp(24))
        })

        val biometric = BiometricUnlock.isAvailable(this, vaultId)
        if (biometric) {
            col.addView(filledButton(getString(R.string.af_unlock_biometrics)) { doBiometric() })
            col.addView(spacer(dp(12)))
        }
        val pw = EditText(this).apply {
            // Above the default size the hint would be cut short, so a label goes over the field
            // instead, as the app's labels float over theirs.
            if (!textLarge) hint = getString(R.string.af_master_password)
            setHintTextColor(color(R.color.bramble_af_muted))
            setTextColor(color(R.color.bramble_af_foreground))
            typeface = BrambleType.body(this@BrambleUnlockActivity)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            imeOptions = EditorInfo.IME_ACTION_DONE
            background = fieldBox()
            setPadding(dp(16), dp(13), dp(16), dp(13))
            setOnEditorActionListener { _, _, _ -> doPassword(text.toString()); true }
        }
        passwordField = pw
        col.addView(if (textLarge) labelled(R.string.af_master_password, pw) else pw)
        col.addView(spacer(dp(12)))
        errorView = TextView(this).apply {
            setTextColor(color(R.color.bramble_af_destructive))
            typeface = BrambleType.body(this@BrambleUnlockActivity)
            textSize = 13f
            setPadding(0, 0, 0, dp(8))
            visibility = View.GONE
        }
        col.addView(errorView)
        // With biometrics offered first, the password's button is the outline under it.
        val unlock = getString(R.string.af_unlock_vault)
        col.addView(
            if (biometric) outlinedButton(unlock) { doPassword(pw.text.toString()) }
            else filledButton(unlock) { doPassword(pw.text.toString()) },
        )
        scroll.addView(col)
        outer.addView(scroll)
        setContent(outer)

        // Cached biometric present: pop the prompt right away; password is the fallback.
        if (biometric) doBiometric()
    }

    private fun doBiometric() {
        if (busy) return
        setError(null)
        BiometricUnlock.unlock(this, vaultId, getString(R.string.af_biometric_prompt_title)) { result ->
            when (result) {
                is BiometricUnlock.Result.Ok -> proceedWithVek(result.vekB64, unlocked = true)
                BiometricUnlock.Result.NoSecret -> setError(getString(R.string.af_err_enter_password))
                BiometricUnlock.Result.Invalidated -> setError(getString(R.string.af_err_biometrics_changed))
                BiometricUnlock.Result.Cancelled -> { /* stay on the password screen */ }
                is BiometricUnlock.Result.Error -> setError(result.message)
            }
        }
    }

    // Master-password unlock: Argon2id via the shared core against the vault's password slot.
    private fun doPassword(password: String) {
        if (busy || password.isEmpty()) return
        val slot = try { VaultReader.decode(this, vaultId).passwordSlot } catch (e: Exception) { null }
        if (slot == null) {
            setError(getString(R.string.af_err_no_password))
            return
        }
        busy = true
        setError(null)
        Thread {
            val outcome = try {
                // Counted with the app's tries.
                val tried = UnlockAttempts.attempt(this) {
                    unwrapVekPassword(
                        password, b64(slot.salt), b64(slot.slotId), b64(slot.verifier),
                        b64(slot.wrapIv), b64(slot.wrappedVek), verifierPrefix(),
                    )
                }
                val vek = if (tried == UnlockAttempts.Try.Done(true)) exportVek() else null
                Result.success(tried to vek)
            } catch (e: Exception) {
                Result.failure(e)
            }
            runOnUiThread {
                busy = false
                outcome.onSuccess { (tried, vek) ->
                    when {
                        vek != null -> proceedWithVek(vek, unlocked = true)
                        tried is UnlockAttempts.Try.Wait -> setError(
                            getString(R.string.af_err_wait, DateUtils.formatElapsedTime((tried.ms + 999) / 1000)),
                        )
                        else -> setError(getString(R.string.af_err_incorrect_password))
                    }
                }
                outcome.onFailure { setError(it.message ?: getString(R.string.af_err_unlock_failed)) }
            }
        }.start()
    }

    // VEK in hand: load it into the core + slide the keep-unlocked window (off the main thread),
    // then hand off to the subclass. The subclass does its own reads on its own thread.
    private fun proceedWithVek(vekB64: String, unlocked: Boolean) {
        unlockedNow = unlocked
        showSpinner()
        Thread {
            val ok = try {
                unlockWithVek(vekB64)
                KeepUnlockedStore.save(this, vekB64, vaultId)
                vaultId?.let { VaultReader.recordOpened(this, it) }
                true
            } catch (e: Exception) {
                false
            }
            runOnUiThread {
                if (ok) {
                    onVekReady(vekB64)
                } else {
                    setError(getString(R.string.af_err_unlock_failed))
                    if (passwordField == null) showUnlock()
                }
            }
        }.start()
    }

    // --- view helpers (programmatic UI; no XML layouts), shared with subclasses ---

    protected fun setContent(view: View) {
        root.removeAllViews()
        root.addView(view, FrameLayout.LayoutParams(MATCH, MATCH))
    }

    protected fun showSpinner() {
        val box = FrameLayout(this)
        box.addView(ProgressBar(this).apply { isIndeterminate = true }, FrameLayout.LayoutParams(dp(48), dp(48), Gravity.CENTER))
        setContent(box)
    }

    protected fun setError(message: String?) {
        val e = errorView ?: return
        if (message == null) {
            e.visibility = View.GONE
        } else {
            e.text = message
            e.visibility = View.VISIBLE
        }
    }

    /** The unlock screen's title, as the app's: the vault's name, and with others to switch to, a pill
     * that opens the vault menu. */
    private fun vaultTitle(): View {
        val name = VaultReader.vaultName(this, vaultId) ?: getString(R.string.app_name)
        val title = TextView(this).apply {
            text = name
            setTextColor(color(R.color.bramble_af_foreground))
            titleFace()
            heading(22f)
            gravity = Gravity.CENTER
        }
        if (menu.size < 2) return title
        title.maxLines = 1
        title.ellipsize = android.text.TextUtils.TruncateAt.END
        // The pill keeps to the screen's width, the name giving way to its chevron.
        title.maxWidth = resources.displayMetrics.widthPixels - dp(48 + 24 + 20 + 4)
        return LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            background = ripple(pill(color(R.color.bramble_af_fill), Color.TRANSPARENT))
            setPadding(dp(14), dp(2), dp(10), dp(2))
            addView(title)
            addView(chevron(20).apply { (layoutParams as LinearLayout.LayoutParams).marginStart = dp(4) })
            switches(this, name)
        }
    }

    /** The vault a screen reads and saves to, once there is more than one: its name beside a dot in its
     * colour. Null with one vault. With others to open, a menu of every vault. */
    protected fun vaultTag(switchable: Boolean): View? {
        if (menu.size < 2) return null
        val name = VaultReader.vaultName(this, vaultId) ?: return null
        return LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(View(this@BrambleUnlockActivity).apply {
                background = pill(ink, ink)
                layoutParams = LinearLayout.LayoutParams(dp(8), dp(8)).apply { marginEnd = dp(6) }
            })
            addView(TextView(this@BrambleUnlockActivity).apply {
                text = name
                setTextColor(color(R.color.bramble_af_foreground))
                typeface = BrambleType.body(this@BrambleUnlockActivity, 600)
                textSize = 13f
                maxLines = 1
                ellipsize = android.text.TextUtils.TruncateAt.END
            })
            if (switchable) {
                addView(chevron(14).apply { (layoutParams as LinearLayout.LayoutParams).marginStart = dp(6) })
                background = ripple(null)
                switches(this, name)
            } else {
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
                isFocusable = true
                contentDescription = getString(R.string.af_vault_label, name)
                for (i in 0 until childCount) getChildAt(i).importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            }
        }
    }

    private fun chevron(sizeDp: Int) = ImageView(this).apply {
        setImageResource(R.drawable.ic_chevron_down)
        setColorFilter(color(R.color.bramble_af_muted))
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        layoutParams = LinearLayout.LayoutParams(dp(sizeDp), dp(sizeDp))
    }

    /** A tap on `view` opens the vault menu: every vault, the open one ticked. */
    private fun switches(view: LinearLayout, name: String) {
        view.isClickable = true
        view.isFocusable = true
        view.contentDescription = getString(R.string.af_vault_switch, name)
        for (i in 0 until view.childCount) view.getChildAt(i).importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        view.accessibilityDelegate = object : View.AccessibilityDelegate() {
            override fun onInitializeAccessibilityNodeInfo(host: View, info: android.view.accessibility.AccessibilityNodeInfo) {
                super.onInitializeAccessibilityNodeInfo(host, info)
                info.className = Button::class.java.name
            }
        }
        view.setOnClickListener {
            val popup = PopupMenu(this, view)
            menu.forEachIndexed { i, (id, label) ->
                popup.menu.add(1, i, i, label).isChecked = id == vaultId
            }
            popup.menu.setGroupCheckable(1, true, true)
            popup.setOnMenuItemClickListener { item ->
                switchVault(menu[item.itemId].first)
                true
            }
            popup.show()
        }
    }

    /** Bramble's glyph in the text's colour, as the app draws it over its unlock screen. */
    protected fun glyph(sizeDp: Int) = ImageView(this).apply {
        setImageResource(R.drawable.bramble_glyph)
        setColorFilter(color(R.color.bramble_af_foreground))
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        layoutParams = LinearLayout.LayoutParams(dp(sizeDp), dp(sizeDp))
    }

    protected fun centered() = LinearLayout.LayoutParams(WRAP, WRAP).apply { gravity = Gravity.CENTER_HORIZONTAL }

    protected fun spacer(h: Int) = View(this).apply { layoutParams = LinearLayout.LayoutParams(MATCH, h) }

    /** The app's pill: black on light, white on dark. */
    protected fun filledButton(label: String, onClick: () -> Unit) =
        pillButton(label, color(R.color.bramble_af_on_primary), color(R.color.bramble_af_primary), color(R.color.bramble_af_primary), onClick)

    /** The pill's outline, for the second of two ways on. */
    protected fun outlinedButton(label: String, onClick: () -> Unit) =
        pillButton(label, color(R.color.bramble_af_foreground), Color.TRANSPARENT, color(R.color.bramble_af_border), onClick)

    private fun pillButton(label: String, ink: Int, fill: Int, stroke: Int, onClick: () -> Unit) = Button(this).apply {
        text = label
        isAllCaps = false
        typeface = BrambleType.body(this@BrambleUnlockActivity, 600)
        textSize = 15f
        setTextColor(ink)
        // No raised shadow: the app's buttons sit flat on the page.
        stateListAnimator = null
        background = ripple(pill(fill, stroke))
        minHeight = dp(48)
        setPadding(dp(20), dp(12), dp(20), dp(12))
        setOnClickListener { onClick() }
        layoutParams = LinearLayout.LayoutParams(MATCH, WRAP)
    }

    /** Words that act, in the tint, as the app's Cancel and links are. */
    protected fun textButton(label: String, onClick: () -> Unit) = Button(this).apply {
        text = label
        isAllCaps = false
        typeface = BrambleType.body(this@BrambleUnlockActivity, 500)
        textSize = 16f
        setTextColor(ink)
        stateListAnimator = null
        background = ripple(null)
        setOnClickListener { onClick() }
    }

    protected fun roundedFill(fill: Int, stroke: Int, radiusDp: Int = 14) =
        android.graphics.drawable.GradientDrawable().apply {
            cornerRadius = dp(radiusDp).toFloat()
            setColor(fill)
            setStroke(dp(1), stroke)
        }

    /** A pill: rounded to half its height, whatever that turns out to be. */
    protected fun pill(fill: Int, stroke: Int) = roundedFill(fill, stroke, 999)

    /** The app's field: a soft fill inside an edge that clears 3:1. */
    protected fun fieldBox(pill: Boolean = false) =
        if (pill) pill(color(R.color.bramble_af_fill), color(R.color.bramble_af_field_border))
        else roundedFill(color(R.color.bramble_af_fill), color(R.color.bramble_af_field_border))

    /** A press shows as the field's fill spreading under the finger, within `shape` when given. */
    protected fun ripple(shape: android.graphics.drawable.Drawable?) = android.graphics.drawable.RippleDrawable(
        android.content.res.ColorStateList.valueOf(color(R.color.bramble_af_fill)),
        shape,
        shape ?: pill(Color.WHITE, Color.TRANSPARENT),
    )

    /** Titles are Nunito, bold, as the app's are. */
    protected fun TextView.titleFace() {
        typeface = BrambleType.heading(this@BrambleUnlockActivity)
    }

    /** The open vault's tint, as the app draws in it (Tint in BrambleStyle.kt), or Bramble's own. */
    protected var ink: Int = 0
        private set

    /** The system's dark theme is on: the tiles take their dark tones. */
    protected val dark get() =
        (resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
            android.content.res.Configuration.UI_MODE_NIGHT_YES

    protected fun color(res: Int) = androidx.core.content.ContextCompat.getColor(this, res)

    /** Above the default text size, where the app wraps text it would otherwise cut short
     * (docs/display-accessibility.md). */
    protected val textLarge get() = resources.configuration.fontScale > 1.05f

    /** A heading grows at 60% of the text's rate, as the app's headings do. */
    private fun headingPx(sp: Float): Float = TypedValue.applyDimension(
        TypedValue.COMPLEX_UNIT_DIP,
        sp * (1 + (resources.configuration.fontScale - 1) * 0.6f),
        resources.displayMetrics,
    )

    protected fun TextView.heading(sp: Float) = setTextSize(TypedValue.COMPLEX_UNIT_PX, headingPx(sp))

    /** A heading that shares its row with a button: one line, shrinking rather than breaking a word
     * when a large text size leaves it too little room. */
    protected fun TextView.rowHeading(sp: Float) {
        maxLines = 1
        val max = headingPx(sp).toInt()
        TextViewCompat.setAutoSizeTextTypeUniformWithConfiguration(
            this, minOf(dp(12), max), max, 1, TypedValue.COMPLEX_UNIT_PX,
        )
    }

    /** A field with its label over it. */
    protected fun labelled(labelRes: Int, input: View) = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(0, 0, 0, dp(12))
        input.id = View.generateViewId()
        addView(TextView(this@BrambleUnlockActivity).apply {
            labelFor = input.id // TalkBack names the field by this label
            text = getString(labelRes)
            setTextColor(color(R.color.bramble_af_muted))
            typeface = BrambleType.body(this@BrambleUnlockActivity)
            textSize = 13f
            setPadding(0, 0, 0, dp(6))
        })
        addView(input)
    }

    protected fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    protected fun b64(bytes: ByteArray): String = android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)

    protected val MATCH get() = ViewGroup.LayoutParams.MATCH_PARENT
    protected val WRAP get() = ViewGroup.LayoutParams.WRAP_CONTENT
}
