package app.bramble.mobile

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.IntentSender
import android.os.Build
import android.os.CancellationSignal
import android.os.SystemClock
import android.service.autofill.AutofillService
import android.service.autofill.Dataset
import android.service.autofill.FillCallback
import android.service.autofill.FillContext
import android.service.autofill.FillRequest
import android.service.autofill.FillResponse
import android.service.autofill.InlinePresentation
import android.service.autofill.SaveCallback
import android.service.autofill.SaveInfo
import android.service.autofill.SaveRequest
import android.util.Log
import android.view.autofill.AutofillId
import android.widget.inline.InlinePresentationSpec
import androidx.annotation.RequiresApi
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

// Bramble's classic AOSP AutofillService. Runs in our own package (a dedicated :autofill
// process), reads the real encrypted vault directly, and authenticates itself before any
// entry data is revealed. Locked fills surface a single "Unlock to autofill" dataset whose
// dataset-level authentication launches the unlock Activity; the Activity authenticates,
// shows a searchable list, and returns the chosen Dataset, which the framework fills
// directly. While a vault's keep-unlocked window is live, fills skip auth and its matched logins
// fill straight from the dropdown, beside those of every other vault open. Opt-in inline keyboard
// suggestions and TOTP fill round out the parity with the iOS Credential Provider. See
// docs/mobile-port.md.
@RequiresApi(Build.VERSION_CODES.O)
class BrambleAutofillService : AutofillService() {

    private val requestCode = AtomicInteger(1)

    private companion object {
        // Off the main looper, which also runs the system-timed bind/unbind callbacks (#56). One at
        // a time; 8 MB like the main thread, as AssistStructure unparcels each view level recursively.
        val worker = AutofillWorker(
            Executors.newSingleThreadExecutor { r ->
                Thread(null, r, "BrambleAutofill", 8L shl 20).apply { isDaemon = true }
            },
        ) { e -> Log.e(BrambleAutofill.LOG_TAG, "autofill request failed", e) }
    }

    override fun onFillRequest(
        request: FillRequest,
        cancellationSignal: CancellationSignal,
        callback: FillCallback,
    ) {
        val isCancelled = { cancellationSignal.isCanceled }
        worker.run(isCancelled, work = { fill(request, isCancelled) }, reply = { callback.onSuccess(it) })
    }

    private fun fill(request: FillRequest, isCancelled: () -> Boolean): FillResponse? {
        val started = SystemClock.elapsedRealtime()
        // Whether the keyboard asked for inline suggestions (diagnostic log only).
        val inlineRequested =
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && request.inlineSuggestionsRequest != null

        val context = request.fillContexts.lastOrNull()
        val structure = context?.structure
        // Never autofill into Bramble's own UI (its webview fields are served from
        // localhost): no "Unlock to autofill" on the master-password or entry forms.
        if (structure == null || isOwnApp(structure) || !VaultReader.hasVault(this)) return null
        val parsed = StructureParser.parse(structure, focusedId(context), isCancelled) ?: return null
        // Most requests (a chat, a feed) have nothing to fill: answer before any lookup.
        if (!parsed.hasFields || parsed.isIsolated || parsed.packageName == packageName) {
            Log.d(
                BrambleAutofill.LOG_TAG,
                "onFillRequest no fields pkg=${parsed.packageName} nodes=${parsed.nodeCount} " +
                    "truncated=${parsed.truncated} ms=${SystemClock.elapsedRealtime() - started}",
            )
            return null
        }
        // Resolve the hosts we may auto-match: a verified browser vouches for its webDomain; a
        // native app is matched only to domains it is proven to own via Digital Asset Links (its
        // spoofable webDomain and package name are never trusted). Either may be empty, leaving the
        // user the manual searchable list.
        val trustedBrowser = TrustedBrowsers.isTrustedBrowser(this, parsed.packageName)
        val appDomains =
            if (trustedBrowser) emptyList() else DigitalAssetLinks.verifiedDomainsFor(this, parsed.packageName)
        val ownScreen = DigitalAssetLinks.isOwnScreen(appDomains, parsed.origin)
        val hosts = when {
            trustedBrowser -> parsed.requestedHosts(isTrustedBrowser = true)
            ownScreen -> appDomains
            else -> emptyList()
        }
        val browserApp = trustedBrowser || TrustedBrowsers.isBrowserApp(this, parsed.packageName)
        val pageInApp = if (browserApp || ownScreen) null else parsed.fieldHost ?: ""
        val matchPackage = if (browserApp) null else parsed.packageName
        val callerCerts =
            if (matchPackage != null) TrustedBrowsers.signingCertHashes(packageManager, matchPackage)
            else emptySet()
        val association = associationFor(parsed, trustedBrowser, browserApp, callerCerts, pageInApp)
        // Page-side diagnostics only (field counts + the page's own domain/package). Never
        // logs vault data.
        Log.d(
            BrambleAutofill.LOG_TAG,
            "onFillRequest user=${parsed.usernameIds.size} pass=${parsed.passwordIds.size} " +
                "otp=${parsed.otpIds.size} pkg=${parsed.packageName} browser=$trustedBrowser " +
                "browserApp=$browserApp hosts=$hosts inlineReqByKeyboard=$inlineRequested " +
                "nodes=${parsed.nodeCount} truncated=${parsed.truncated} ms=${SystemClock.elapsedRealtime() - started}",
        )
        if (isCancelled()) return null
        return try {
            buildResponse(request, parsed, hosts, matchPackage, callerCerts, association)
        } catch (e: Exception) {
            Log.e(BrambleAutofill.LOG_TAG, "onFillRequest failed", e)
            null
        }
    }

    private fun buildResponse(
        request: FillRequest,
        parsed: ParsedStructure,
        hosts: List<String>,
        matchPackage: String?,
        callerCerts: Set<String>,
        association: Association?,
    ): FillResponse {
        val inline = inlineContext(request)
        val builder = FillResponse.Builder()
        val filled = addDirectDatasets(builder, parsed, hosts, matchPackage, callerCerts, association, inline)
        if (!filled) addLockedDataset(builder, parsed, hosts, matchPackage, callerCerts, association, inline)
        addSaveInfo(builder, parsed)
        return builder.build()
    }

    // The vaults whose keep-unlocked window is live: decrypt and offer the matched logins of each for a
    // direct fill, plus a "Show all" entry into the searchable list, which can open the others too. No
    // re-auth. Returns false, for the auth dataset instead, when none is.
    private fun addDirectDatasets(
        builder: FillResponse.Builder,
        parsed: ParsedStructure,
        hosts: List<String>,
        matchPackage: String?,
        callerCerts: Set<String>,
        association: Association?,
        inline: InlineContext?,
    ): Boolean {
        return try {
            val now = System.currentTimeMillis()
            val open = openVaults(parsed, hosts, matchPackage, callerCerts, association, now)
            if (open.isEmpty()) return false
            val inlineRows = inline?.rowsEach(open.map { if (quickTypeEnabled(it.id)) it.matches.size else 0 })
            for ((i, vault) in open.withIndex()) {
                val named = vault.takeIf { open.size > 1 }
                val copyTotp = TotpCopy.enabled(this, vault.id)
                for ((at, login) in vault.matches.withIndex()) {
                    val inlinePres =
                        if (inlineRows == null || at >= inlineRows[i]) null
                        else inline.next(login.displayTitle(this), Datasets.secondLine(login, named))
                    if (copyTotp && Totp.generate(login.totp, now) != null) {
                        builder.addDataset(totpCopyDataset(parsed, login, named, inlinePres))
                    } else {
                        Datasets.fillDataset(this, login, parsed.usernameIds, parsed.passwordIds, parsed.otpIds, now, inlinePres, named)
                            ?.let { builder.addDataset(it) }
                    }
                }
            }
            builder.addDataset(showAllDataset(parsed, hosts, matchPackage, callerCerts, association, inline))
            true
        } catch (e: Exception) {
            Log.e(BrambleAutofill.LOG_TAG, "directFill failed; falling back to auth", e)
            false
        }
    }

    // Every vault with a live session, with its logins for this form.
    private fun openVaults(
        parsed: ParsedStructure,
        hosts: List<String>,
        matchPackage: String?,
        callerCerts: Set<String>,
        association: Association?,
        now: Long,
    ): List<OpenVault> {
        val live = VaultReader.liveVaults(this)
        return live.mapNotNull { vault ->
            try {
                val logins = CoreSession.borrow(vault.vekB64, vault.id) { VaultReader.readLogins(this, vault.id) }
                // Filtered here so a login with nothing for this form takes no inline slot.
                val matches = VaultReader.offered(logins, hosts, matchPackage, callerCerts, association?.pageInApp).filter {
                    Datasets.canFill(it, parsed.usernameIds.isNotEmpty(), parsed.passwordIds.isNotEmpty(), parsed.otpIds.isNotEmpty(), now)
                }
                // Slide the window forward. Android doesn't say which login gets filled, so with several
                // vaults open, one of its logins being offered is what counts as using a vault.
                if (live.size == 1 || matches.isNotEmpty()) KeepUnlockedStore.slide(this, vault.id)
                VaultReader.openVault(this, vault.id, logins, matches)
            } catch (e: Exception) {
                Log.e(BrambleAutofill.LOG_TAG, "reading an open vault failed; leaving it out", e)
                null
            }
        }
    }

    // Locked: one dataset that authenticates before revealing anything.
    @Suppress("DEPRECATION")
    private fun addLockedDataset(
        builder: FillResponse.Builder,
        parsed: ParsedStructure,
        hosts: List<String>,
        matchPackage: String?,
        callerCerts: Set<String>,
        association: Association?,
        inline: InlineContext?,
    ) {
        val pres = Datasets.presentation(this, getString(R.string.app_name), getString(R.string.af_ds_unlock))
        val inlinePres = inline?.next(getString(R.string.app_name), getString(R.string.af_ds_unlock))
        val dataset = Dataset.Builder(pres)
        for (id in parsed.allIds) setAuthValue(dataset, id, pres, inlinePres)
        dataset.setAuthentication(authSender(parsed, hosts, matchPackage, callerCerts, association, showAll = false))
        builder.addDataset(dataset.build())
    }

    // A login with an authenticator key while "Copy 2FA codes when filling" is on (#99): filled
    // through TotpCopyActivity, the one step that learns which login was chosen, to copy its code.
    @Suppress("DEPRECATION")
    private fun totpCopyDataset(parsed: ParsedStructure, login: AutofillLogin, vault: OpenVault?, inlinePres: InlinePresentation?): Dataset {
        val pres = Datasets.presentation(this, login, vault)
        val builder = Dataset.Builder(pres)
        for (id in parsed.allIds) setAuthValue(builder, id, pres, inlinePres)
        val intent = Intent(this, TotpCopyActivity::class.java).apply {
            putExtra(TotpCopyActivity.EXTRA_LOGIN_ID, login.id)
            putExtra(TotpCopyActivity.EXTRA_VAULT_ID, login.vaultId)
            putParcelableArrayListExtra(AutofillUnlockActivity.EXTRA_USERNAME_IDS, ArrayList(parsed.usernameIds))
            putParcelableArrayListExtra(AutofillUnlockActivity.EXTRA_PASSWORD_IDS, ArrayList(parsed.passwordIds))
            putParcelableArrayListExtra(AutofillUnlockActivity.EXTRA_OTP_IDS, ArrayList(parsed.otpIds))
        }
        builder.setAuthentication(
            PendingIntent.getActivity(this, requestCode.getAndIncrement(), intent, pendingIntentFlags()).intentSender,
        )
        return builder.build()
    }

    // A "Show all logins" entry: authenticates (or reuses the live session) into the full
    // searchable list. Used in the unlocked dropdown so the user can reach non-matching logins.
    @Suppress("DEPRECATION")
    private fun showAllDataset(
        parsed: ParsedStructure,
        hosts: List<String>,
        matchPackage: String?,
        callerCerts: Set<String>,
        association: Association?,
        inline: InlineContext?,
    ): Dataset {
        val pres = Datasets.presentation(this, getString(R.string.af_ds_show_all_logins), getString(R.string.af_ds_search_vault))
        val inlinePres = inline?.next(getString(R.string.af_ds_show_all), getString(R.string.af_ds_search_vault))
        val builder = Dataset.Builder(pres)
        for (id in parsed.allIds) setAuthValue(builder, id, pres, inlinePres)
        builder.setAuthentication(authSender(parsed, hosts, matchPackage, callerCerts, association, showAll = true))
        return builder.build()
    }

    @Suppress("DEPRECATION")
    private fun setAuthValue(
        builder: Dataset.Builder,
        id: android.view.autofill.AutofillId,
        pres: android.widget.RemoteViews,
        inline: InlinePresentation?,
    ) {
        if (inline != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            builder.setValue(id, null, pres, inline)
        } else {
            builder.setValue(id, null, pres)
        }
    }

    // Attach a SaveInfo so Android offers "Save to Bramble?" after a sign-in, when the user
    // has opted into save capture. Needs a password field to save against.
    private fun addSaveInfo(builder: FillResponse.Builder, parsed: ParsedStructure) {
        if (!offerToSaveEnabled() || parsed.passwordIds.isEmpty()) return
        val type = SaveInfo.SAVE_DATA_TYPE_PASSWORD or
            (if (parsed.usernameIds.isNotEmpty()) SaveInfo.SAVE_DATA_TYPE_USERNAME else 0)
        val save = SaveInfo.Builder(type, parsed.passwordIds.toTypedArray())
        if (parsed.usernameIds.isNotEmpty()) save.setOptionalIds(parsed.usernameIds.toTypedArray())
        builder.setSaveInfo(save.build())
    }

    private fun offerToSaveEnabled(): Boolean {
        val prefs = BrambleAutofill.appPrefs(this, BrambleAutofill.CAPACITOR_PREFS)
        // Default true (DEFAULT_OFFER_TO_SAVE): absent means on.
        return prefs.getString(BrambleAutofill.PREF_OFFER_TO_SAVE, null)?.trim() != "false"
    }

    // PendingIntent into the unlock Activity, carrying the field ids + requested hosts so the
    // Activity can build the chosen Dataset. Mutable so the framework can attach its extras.
    private fun authSender(
        parsed: ParsedStructure,
        hosts: List<String>,
        matchPackage: String?,
        callerCerts: Set<String>,
        association: Association?,
        showAll: Boolean,
    ): IntentSender {
        val intent = Intent(this, AutofillUnlockActivity::class.java).apply {
            putParcelableArrayListExtra(AutofillUnlockActivity.EXTRA_USERNAME_IDS, ArrayList(parsed.usernameIds))
            putParcelableArrayListExtra(AutofillUnlockActivity.EXTRA_PASSWORD_IDS, ArrayList(parsed.passwordIds))
            putParcelableArrayListExtra(AutofillUnlockActivity.EXTRA_OTP_IDS, ArrayList(parsed.otpIds))
            putStringArrayListExtra(AutofillUnlockActivity.EXTRA_HOSTS, ArrayList(hosts))
            putStringArrayListExtra(AutofillUnlockActivity.EXTRA_PAGE_HOSTS, ArrayList(parsed.pageHosts()))
            putExtra(AutofillUnlockActivity.EXTRA_LABEL, hosts.firstOrNull() ?: "")
            putExtra(AutofillUnlockActivity.EXTRA_SHOW_ALL, showAll)
            // Null ones too: the app being filled sends this intent, and can add any extra it lacks.
            putExtra(AutofillUnlockActivity.EXTRA_MATCH_PACKAGE, matchPackage)
            putStringArrayListExtra(AutofillUnlockActivity.EXTRA_CALLER_CERTS, ArrayList(callerCerts))
            putExtra(AutofillUnlockActivity.EXTRA_ASSOC_URI, association?.uri)
            putExtra(AutofillUnlockActivity.EXTRA_ASSOC_LABEL, association?.label)
            putExtra(AutofillUnlockActivity.EXTRA_PAGE_IN_APP, association?.pageInApp)
        }
        return PendingIntent.getActivity(this, requestCode.getAndIncrement(), intent, pendingIntentFlags()).intentSender
    }

    // Inline suggestions are opt-in: only built when keyboard suggestions are on for the vault these
    // screens open and the keyboard requested them (API 30+).
    private fun inlineContext(request: FillRequest): InlineContext? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
        if (!quickTypeEnabled(VaultReader.autofillVaultId(this))) return null
        val inlineRequest = request.inlineSuggestionsRequest ?: return null
        val specs = inlineRequest.inlinePresentationSpecs
        if (specs.isEmpty() || inlineRequest.maxSuggestionCount <= 0) return null
        return InlineContext(this, specs, inlineRequest.maxSuggestionCount, attributionIntent())
    }

    private fun attributionIntent(): PendingIntent {
        val intent = Intent(this, MainActivity::class.java)
        return PendingIntent.getActivity(this, 0, intent, pendingIntentFlags())
    }

    private fun pendingIntentFlags(): Int {
        var flags = PendingIntent.FLAG_CANCEL_CURRENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) flags = flags or PendingIntent.FLAG_MUTABLE
        return flags
    }

    private fun quickTypeEnabled(vaultId: String?): Boolean =
        BrambleAutofill.vaultSwitch(this, BrambleAutofill.PREF_AUTOFILL_QUICKTYPE, vaultId)

    // The field that was tapped; before Android 10, the parser goes by what has the focus.
    private fun focusedId(context: FillContext): AutofillId? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) context.focusedId else null

    // True when the request comes from Bramble itself (its own webview UI). A provider must
    // not offer to fill or save inside its own app.
    private fun isOwnApp(structure: android.app.assist.AssistStructure): Boolean =
        structure.activityComponent?.packageName == packageName

    /** The association a confirmed "fill and save" records: `uri` is what gets saved, `label` is what the
     * prompt shows. `pageInApp` is as in VaultReader.matches. */
    private class Association(val uri: String, val label: String, val pageInApp: String? = null)

    // A verified browser vouches for its webDomain; any other caller's identity is its
    // package and signing certificate. The label is display only (the app's own name / the host);
    // what lands on the entry is what the OS verified.
    private fun associationFor(
        parsed: ParsedStructure,
        trustedBrowser: Boolean,
        browserApp: Boolean,
        callerCerts: Set<String>,
        pageInApp: String?,
    ): Association? {
        if (browserApp) {
            if (!trustedBrowser) return null
            val host = parsed.fieldHost ?: return null
            return Association("https://$host", host)
        }
        val pkg = parsed.packageName ?: return null
        if (pkg.isEmpty() || pkg == packageName) return null
        val label = try {
            val info = packageManager.getApplicationInfo(pkg, 0)
            packageManager.getApplicationLabel(info).toString().ifEmpty { pkg }
        } catch (e: Exception) {
            pkg
        }
        return Association(VaultReader.appUri(pkg, callerCerts), label, pageInApp)
    }

    // The user confirmed "Save to Bramble?". Capture the submitted username + password and
    // hand them to the main app, which saves through its proven entry-creation path. We do
    // not write the encrypted vault from here (no re-implemented blob/entry crypto).
    override fun onSaveRequest(request: SaveRequest, callback: SaveCallback) {
        worker.run(work = { save(request) }, reply = { callback.onSuccess() })
    }

    private fun save(request: SaveRequest) {
        try {
            val context = request.fillContexts.lastOrNull()
            val structure = context?.structure
            if (structure != null && !isOwnApp(structure)) {
                val parsed = StructureParser.parse(structure, focusedId(context)) ?: return
                val password = parsed.password ?: ""
                if (password.isNotEmpty() && parsed.packageName != packageName) {
                    // The site or app a "fill and save" pick would record, so a spoofed webDomain
                    // can't seed an entry that later matches the real site.
                    val trustedBrowser = TrustedBrowsers.isTrustedBrowser(this, parsed.packageName)
                    val browserApp = trustedBrowser || TrustedBrowsers.isBrowserApp(this, parsed.packageName)
                    val ownScreen = browserApp || DigitalAssetLinks.isOwnScreen(
                        DigitalAssetLinks.verifiedDomainsFor(this, parsed.packageName), parsed.origin,
                    )
                    val pageInApp = if (ownScreen) null else parsed.fieldHost
                    val callerCerts = TrustedBrowsers.signingCertHashes(packageManager, parsed.packageName ?: "")
                    val site = associationFor(parsed, trustedBrowser, browserApp, callerCerts, pageInApp)
                    // A website's login typed in an app is the website's, not the app's.
                    val name = pageInApp ?: site?.label ?: parsed.packageName ?: ""
                    val website =
                        if (browserApp) null
                        else DigitalAssetLinks.websiteToSaveFor(this, parsed.packageName, parsed.pageHosts())
                    PendingSave.write(this, name, site?.uri ?: "", website, parsed.username ?: "", password)
                    val launch = Intent(this, MainActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                    startActivity(launch)
                }
            }
        } catch (e: Exception) {
            Log.e(BrambleAutofill.LOG_TAG, "onSaveRequest failed", e)
        }
    }
}

// Hands out a capped sequence of inline presentations, one per dataset, reusing the last
// spec when there are more datasets than specs.
@RequiresApi(Build.VERSION_CODES.R)
private class InlineContext(
    private val context: Context,
    private val specs: List<InlinePresentationSpec>,
    private val max: Int,
    private val attribution: PendingIntent,
) {
    private var used = 0

    /** How many of each vault's logins get a suggestion, sharing the keyboard's room. */
    fun rowsEach(counts: List<Int>): List<Int> =
        uniffi.vault_crypto.rowsEach(counts.map { it.toUInt() }, (max - used).toUInt()).map { it.toInt() }

    fun next(title: String, subtitle: String): InlinePresentation? {
        if (used >= max) return null
        val spec = specs.getOrNull(minOf(used, specs.size - 1)) ?: return null
        val pres = InlineHelper.build(context, spec, title, subtitle, attribution) ?: return null
        used++
        return pres
    }
}
