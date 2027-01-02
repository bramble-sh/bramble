package app.bramble.mobile

import android.app.assist.AssistStructure
import android.os.Build
import android.view.View
import android.view.autofill.AutofillId
import androidx.annotation.RequiresApi
import kotlin.math.abs
import uniffi.vault_crypto.hostOf

// Walks an AssistStructure to find the autofillable fields (username / password / one-time
// code) and the target identity: the browser web domain (getWebDomain) for web forms, else
// the app package (getIdPackage). Classification leans on autofill hints, HTML autocomplete
// attributes, input types, and field-name text, requiring a positive signal so we never
// fill an unrelated box. The Android peer of the iOS extension's host matching.
@RequiresApi(Build.VERSION_CODES.O)
class ParsedStructure(
    val packageName: String?,
    /** The host of every web page and frame in the structure, "null" for one with no site. */
    val webDomains: List<String>,
    /** The one page or frame the fields below are in; null for an app's own fields. */
    val origin: WebOrigin?,
    val usernameIds: List<AutofillId>,
    val passwordIds: List<AutofillId>,
    val otpIds: List<AutofillId>,
    val username: String?,
    val password: String?,
    val nodeCount: Int = 0,
    val truncated: Boolean = false,
) {
    /** In a frame the browser says has no site: a sandboxed one, say. Nothing belongs in it. */
    val isIsolated: Boolean get() = origin?.host == "null"
    val hasFields: Boolean get() = usernameIds.isNotEmpty() || passwordIds.isNotEmpty() || otpIds.isNotEmpty()
    val allIds: List<AutofillId> get() = usernameIds + passwordIds + otpIds

    /** The host of the page or frame the fields are in. */
    val fieldHost: String? get() = origin?.site?.let { hostOf(it) }?.ifEmpty { null }

    /** Hosts to match saved logins against: the fields' own page or frame, never another one on
     * screen, whose login they would receive. `webDomain` is attacker-controllable (any app can set
     * it on a virtual view structure) and the package name is not a web identity, so we honour a
     * webDomain ONLY from a verified browser (see TrustedBrowsers) and never derive a host from the
     * package. An untrusted caller gets no host-based auto-match; the user can still open the full
     * searchable list. */
    /** The web pages in the form, which only a trusted browser vouches for. */
    fun pageHosts(): List<String> = webDomains.map { hostOf(it) }.filter { it.isNotEmpty() }

    fun requestedHosts(isTrustedBrowser: Boolean): List<String> {
        return if (isTrustedBrowser) listOfNotNull(fieldHost) else emptyList()
    }
}

/** A page or frame's address, as the browser reports it. Two are the same place only if they are equal. */
data class WebOrigin(val scheme: String?, val host: String?) {
    /** Null for one with no site of its own. Chromium names a sandboxed frame's "null", and it could
     * hold anything. */
    val site: String? get() = host?.takeIf { it != "null" }

    companion object {
        /**
         * The address a node names, or null for one that is where its parent is.
         *
         * Firefox and Chromium 145 and later name every field's own, so a [webField] with none belongs
         * to no site. It is in a sandboxed frame, whose "null" Android 8 to 10 drop, or in an older
         * Chromium, which gives only the page's address and doesn't say that a field is in a frame.
         */
        internal fun of(scheme: String?, host: String?, webField: Boolean): WebOrigin? = when {
            !scheme.isNullOrEmpty() || !host.isNullOrEmpty() -> WebOrigin(scheme?.ifEmpty { null }, host?.ifEmpty { null })
            webField -> WebOrigin(null, null)
            else -> null
        }
    }
}

internal enum class Kind { USERNAME, PASSWORD, OTP }

/** What classification reads off one autofillable text field. */
internal class FieldSignals(
    val autofillHints: List<String> = emptyList(),
    val htmlTag: String? = null,
    val htmlAttributes: List<Pair<String, String>> = emptyList(),
    val inputType: Int = 0,
    val idEntry: String? = null,
    val hint: String? = null,
    val contentDescription: CharSequence? = null,
    val bounds: FieldBounds? = null,
)

/** Where a field sits in its parent, in pixels. */
internal class FieldBounds(val left: Int, val top: Int, val width: Int, val height: Int)

/** The parts of a node the walk reads: a ViewNode on device, a plain tree in tests. */
internal interface NodeReader<N> {
    /** Null when the node names no address of its own, and so is where its parent is. */
    fun origin(node: N): WebOrigin?
    fun isFocused(node: N): Boolean

    /** Null unless the node is an autofillable text field. */
    fun field(node: N): FieldSignals?
    fun childCount(node: N): Int
    fun child(node: N, index: Int): N
}

internal class NodeScan<N>(
    val webDomains: List<String>,
    /** The page or frame every field below is in; see [StructureScan.scan]. */
    val origin: WebOrigin?,
    val usernames: List<N>,
    val passwords: List<N>,
    val otps: List<N>,
    val nodeCount: Int,
    val truncated: Boolean,
)

@RequiresApi(Build.VERSION_CODES.O)
internal object StructureScan {
    // Far past any login screen; caps what a huge foreground app (a long chat) costs per window.
    const val MAX_NODES_PER_WINDOW = 20_000

    // Field-name signals sit at the start of a label.
    const val MAX_SIGNAL_CHARS = 256
    private const val CANCEL_CHECK_EVERY = 256
    private const val CODE_ROW_BOXES = 6

    /** [codeBox] is set on a field that could be one box of a code: see [codeRow]. */
    private class Field<N>(
        val node: N,
        val origin: WebOrigin?,
        var kind: Kind?,
        val editableText: Boolean,
        val codeBox: CodeBox?,
    )

    /** A node to visit, with the page or frame it is in. */
    private class Visit<N>(val node: N, val origin: WebOrigin?)

    private class CodeBox(val label: String, val type: String, val bounds: FieldBounds)

    /**
     * Pre-order walk of every window root. Null when [isCancelled] turns true mid-walk.
     *
     * Fields come from one page or frame: the one with the focus. A page can hold a frame from
     * anywhere, and a login offered for one must not fill the other. With no focus to go by, only a
     * screen whose fields are all in one place has any.
     */
    fun <N> scan(
        roots: List<N>,
        reader: NodeReader<N>,
        maxNodesPerWindow: Int = MAX_NODES_PER_WINDOW,
        isCancelled: () -> Boolean = { false },
    ): NodeScan<N>? {
        val found = ArrayList<Field<N>>()
        var focused: Visit<N>? = null
        val webDomains = LinkedHashSet<String>()
        var visited = 0
        var truncated = false
        // Iterative, children pushed in reverse: the same pre-order as recursion, at any depth.
        val stack = ArrayDeque<Visit<N>>()
        for (root in roots) {
            stack.clear()
            stack.addLast(Visit(root, null))
            var budget = maxNodesPerWindow
            while (stack.isNotEmpty()) {
                if (budget-- <= 0) {
                    truncated = true
                    break
                }
                if (++visited % CANCEL_CHECK_EVERY == 0 && isCancelled()) return null
                val visit = stack.removeLast()
                val node = visit.node
                val origin = reader.origin(node) ?: visit.origin
                // An app's own files are its screens, not web pages.
                if (origin != null && origin.scheme != "file") webDomains.add(origin.site ?: "null")
                // The deepest: a page's view has the focus along with the field in it.
                if (reader.isFocused(node)) focused = Visit(node, origin)
                reader.field(node)?.let { signals ->
                    val kind = classify(signals)
                    val editable = isEditableText(signals)
                    if (kind != null || editable) found.add(Field(node, origin, kind, editable, if (kind == null) codeBox(signals) else null))
                }
                for (i in reader.childCount(node) - 1 downTo 0) stack.addLast(Visit(reader.child(node, i), origin))
            }
        }
        val origins = found.map { it.origin }.distinct()
        val at = focused
        val fields = when {
            at != null && at.origin in origins -> found.filter { it.origin == at.origin }
            origins.size == 1 -> found
            else -> emptyList()
        }
        if (fields.none { it.kind == Kind.OTP }) codeRow(fields).forEach { it.kind = Kind.OTP }
        // A login form with a password but no signalled username: the editable text field
        // just before the first password is almost always the username.
        val firstPwIdx = fields.indexOfFirst { it.kind == Kind.PASSWORD }
        if (firstPwIdx > 0 && fields.none { it.kind == Kind.USERNAME }) {
            for (j in firstPwIdx - 1 downTo 0) {
                val f = fields[j]
                if (f.kind == null && f.editableText) {
                    f.kind = Kind.USERNAME
                    break
                }
            }
        }
        return NodeScan(
            webDomains = webDomains.toList(),
            origin = fields.firstOrNull()?.origin,
            usernames = fields.filter { it.kind == Kind.USERNAME }.map { it.node },
            passwords = fields.filter { it.kind == Kind.PASSWORD }.map { it.node },
            otps = fields.filter { it.kind == Kind.OTP }.map { it.node },
            nodeCount = visited,
            truncated = truncated,
        )
    }

    /**
     * Six matching boxes side by side that nothing marks as a code: a UniFi OS console's sign-in.
     * Browsers leave out a field's inputmode and pattern, so its place and size are all there is.
     */
    private fun <N> codeRow(fields: List<Field<N>>): List<Field<N>> {
        var start = 0
        while (start < fields.size) {
            var end = start + 1
            while (end < fields.size && sideBySide(fields[end - 1].codeBox, fields[end].codeBox)) end++
            if (end - start == CODE_ROW_BOXES) return fields.subList(start, end)
            start = end
        }
        return emptyList()
    }

    /** A web text box with no name, id or placeholder, no wider than it is tall. */
    private fun codeBox(signals: FieldSignals): CodeBox? {
        val bounds = signals.bounds ?: return null
        if (signals.htmlTag?.lowercase() != "input" || !signals.hint.isNullOrEmpty()) return null
        fun attribute(name: String) = signals.htmlAttributes.firstOrNull { it.first == name }?.second.orEmpty()
        if (attribute("name").isNotEmpty() || attribute("id").isNotEmpty()) return null
        if ((attribute("maxlength").toIntOrNull() ?: -1) > 1) return null
        if (bounds.height <= 0 || bounds.width > bounds.height + slack(bounds)) return null
        return CodeBox(attribute("label"), attribute("type"), bounds)
    }

    private fun sideBySide(a: CodeBox?, b: CodeBox?): Boolean {
        // A label they share is the text around the row; labels of their own make them separate fields.
        if (a == null || b == null || a.label != b.label || a.type != b.type) return false
        val slack = slack(a.bounds)
        val step = abs(b.bounds.left - a.bounds.left)
        return abs(a.bounds.top - b.bounds.top) <= slack &&
            abs(a.bounds.height - b.bounds.height) <= slack &&
            abs(a.bounds.width - b.bounds.width) <= slack &&
            step >= a.bounds.width - slack && step <= a.bounds.width * 2
    }

    // The focused box reports itself a few pixels larger than the others.
    private fun slack(bounds: FieldBounds): Int = bounds.height / 10

    fun isEditableText(signals: FieldSignals): Boolean {
        // EditText-like: has an input type, or is an HTML <input>.
        if (signals.inputType != 0) return true
        val tag = signals.htmlTag?.lowercase()
        return tag == "input" || tag == "textarea"
    }

    fun classify(signals: FieldSignals): Kind? {
        for (raw in signals.autofillHints) {
            val h = raw.lowercase()
            // Chromium hands a page's autocomplete token over as a hint, verbatim: `one-time-code`.
            val token = h.replace("-", "").replace("_", "")
            when {
                h.contains("password") -> return Kind.PASSWORD
                token.contains("otp") || token.contains("2fa") || token.contains("onetime") -> return Kind.OTP
                h.contains("username") || h.contains("email") || h == View.AUTOFILL_HINT_USERNAME -> return Kind.USERNAME
            }
        }
        for ((rawName, rawValue) in signals.htmlAttributes) {
            val name = rawName.lowercase()
            if (name != "type" && name != "autocomplete") continue
            val value = rawValue.lowercase()
            if (name == "type" && value == "password") return Kind.PASSWORD
            if (name == "autocomplete") {
                when {
                    value.contains("password") -> return Kind.PASSWORD
                    value.contains("one-time-code") || value.contains("otp") -> return Kind.OTP
                    value.contains("username") || value.contains("email") -> return Kind.USERNAME
                }
            }
        }
        passwordByInputType(signals.inputType)?.let { return it }
        // Field-name / hint text as a last resort.
        val text = listOfNotNull(signals.idEntry, signals.hint, signals.contentDescription)
            .joinToString(" ") { it.take(MAX_SIGNAL_CHARS) }.lowercase()
        return when {
            text.contains("pass") || text.contains("pwd") -> Kind.PASSWORD
            text.contains("otp") || text.contains("one-time") || text.contains("2fa") || text.contains("totp") -> Kind.OTP
            text.contains("user") || text.contains("email") || text.contains("login") || text.contains("phone") -> Kind.USERNAME
            else -> null
        }
    }

    private fun passwordByInputType(inputType: Int): Kind? {
        val cls = inputType and android.text.InputType.TYPE_MASK_CLASS
        val variation = inputType and android.text.InputType.TYPE_MASK_VARIATION
        if (cls == android.text.InputType.TYPE_CLASS_TEXT) {
            when (variation) {
                android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD,
                android.text.InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD,
                android.text.InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD -> return Kind.PASSWORD
                android.text.InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS,
                android.text.InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS -> return Kind.USERNAME
            }
        }
        if (cls == android.text.InputType.TYPE_CLASS_NUMBER &&
            variation == android.text.InputType.TYPE_NUMBER_VARIATION_PASSWORD
        ) {
            return Kind.PASSWORD
        }
        return null
    }
}

@RequiresApi(Build.VERSION_CODES.O)
object StructureParser {

    private val WEB_FIELD_TAGS = setOf("input", "textarea")

    /** Null when [isCancelled] turns true mid-walk. [focusedId] is the field that was tapped. */
    fun parse(
        structure: AssistStructure,
        focusedId: AutofillId?,
        isCancelled: () -> Boolean = { false },
    ): ParsedStructure? {
        val roots = (0 until structure.windowNodeCount).map { structure.getWindowNodeAt(it).rootViewNode }
        val scan = StructureScan.scan(roots, ViewNodeReader(focusedId), isCancelled = isCancelled) ?: return null
        return ParsedStructure(
            // The system checks this one. A view's own package is whatever the app says it is.
            packageName = structure.activityComponent?.packageName,
            webDomains = scan.webDomains,
            origin = scan.origin,
            usernameIds = scan.usernames.mapNotNull { it.autofillId },
            passwordIds = scan.passwords.mapNotNull { it.autofillId },
            otpIds = scan.otps.mapNotNull { it.autofillId },
            username = scan.usernames.firstOrNull()?.let { currentText(it) }?.ifEmpty { null },
            password = scan.passwords.firstOrNull()?.let { currentText(it) }?.ifEmpty { null },
            nodeCount = scan.nodeCount,
            truncated = scan.truncated,
        )
    }

    private fun currentText(node: AssistStructure.ViewNode): String? {
        val v = node.autofillValue
        if (v != null && v.isText) return v.textValue?.toString()
        return node.text?.toString()
    }

    private class ViewNodeReader(private val focusedId: AutofillId?) : NodeReader<AssistStructure.ViewNode> {
        override fun origin(node: AssistStructure.ViewNode): WebOrigin? =
            WebOrigin.of(
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) node.webScheme else null,
                node.webDomain,
                node.htmlInfo?.tag?.lowercase() in WEB_FIELD_TAGS,
            )

        override fun isFocused(node: AssistStructure.ViewNode): Boolean =
            if (focusedId != null) node.autofillId == focusedId else node.isFocused

        override fun field(node: AssistStructure.ViewNode): FieldSignals? {
            if (node.autofillId == null || node.autofillType != View.AUTOFILL_TYPE_TEXT) return null
            val html = node.htmlInfo
            return FieldSignals(
                autofillHints = node.autofillHints?.filterNotNull() ?: emptyList(),
                htmlTag = html?.tag,
                htmlAttributes = html?.attributes?.map { (it.first ?: "") to (it.second ?: "") } ?: emptyList(),
                inputType = node.inputType,
                idEntry = node.idEntry,
                hint = node.hint,
                contentDescription = node.contentDescription,
                bounds = FieldBounds(node.left, node.top, node.width, node.height),
            )
        }

        override fun childCount(node: AssistStructure.ViewNode): Int = node.childCount

        override fun child(node: AssistStructure.ViewNode, index: Int): AssistStructure.ViewNode =
            node.getChildAt(index)
    }
}

// NOTE: the old packageDomainGuesses() reverse-DNS heuristic (com.github.android -> github.com)
// was removed: a sideloaded app could pick a package like com.paypal.evil and harvest the
// victim's paypal.com login. Native-app -> web association must be proven (Digital Asset Links),
// not guessed from the package name; that verified path is a follow-up. Until then a non-browser
// app gets no host-based auto-match, only the manual searchable list.
