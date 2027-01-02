package app.bramble.mobile

// What the autofill picker lists: the page's logins, then the rest, or a search. With more than one
// vault open the logins are under their vault's name, a group each, and each closed one is a row that
// unlocks it (docs/multiple-vaults.md, "Autofill from every open vault"). The Android peer of iOS's
// LoginList.swift; pure, so JVM tests cover it.

/** One row of the picker. Sections are kinds, not strings, so this stays JVM-testable. */
internal sealed class PickerRow {
    data class Section(val kind: SectionKind) : PickerRow()
    /** A vault's name over its logins, by its place among those listed. */
    data class VaultName(val vault: Int) : PickerRow()
    /** `vault` when the row is in a vault's group, `last` when it ends it. */
    class Login(val login: AutofillLogin, val vault: Int?, val last: Boolean) : PickerRow()
    data class Unlock(val vaultId: String, val name: String) : PickerRow()
    data class Empty(val kind: EmptyKind) : PickerRow()
    object NewLogin : PickerRow()
}

internal enum class SectionKind { MATCHES, OTHER_LOGINS, NO_MATCHES, ALL_LOGINS }

internal enum class EmptyKind { NO_LOGINS, NO_RESULTS }

/**
 * The picker's rows: a search looks in every open vault; otherwise the page's matches come first and
 * every other login after them, or all of them when nothing matches (or the caller asked for all).
 * `closed` are the vaults to unlock (id to name), near the top: what the page needs may be in one.
 * With [canCreate], "New login" leads, ahead of everything.
 */
internal fun pickerRows(
    vaults: List<OpenVault>,
    closed: List<Pair<String, String>>,
    showAll: Boolean,
    hasLabel: Boolean,
    tokens: List<String>,
    canCreate: Boolean = false,
): List<PickerRow> {
    val rows = listRows(vaults, closed.map { (id, name) -> PickerRow.Unlock(id, name) }, showAll, hasLabel, tokens)
    if (!canCreate) return rows
    // An empty vault has nothing to list, and "New login" is the way to add one.
    return listOf(PickerRow.NewLogin) + rows.filter { it != PickerRow.Empty(EmptyKind.NO_LOGINS) }
}

private fun listRows(
    vaults: List<OpenVault>,
    unlocks: List<PickerRow>,
    showAll: Boolean,
    hasLabel: Boolean,
    tokens: List<String>,
): List<PickerRow> {
    if (vaults.all { it.logins.isEmpty() }) return unlocks.ifEmpty { listOf(PickerRow.Empty(EmptyKind.NO_LOGINS)) }
    if (tokens.isNotEmpty()) {
        val found = grouped(vaults.map { v -> v.logins.filter { it.matchesQuery(tokens) } })
        return found.ifEmpty { listOf(PickerRow.Empty(EmptyKind.NO_RESULTS)) } + unlocks
    }
    val matches = grouped(vaults.map { it.matches })
    if (!showAll && matches.isNotEmpty()) {
        val others = grouped(
            vaults.map { v ->
                val matched = v.matches.mapTo(HashSet()) { it.id }
                v.logins.filter { it.id !in matched }
            },
        )
        val rest = if (others.isEmpty()) others else listOf(PickerRow.Section(SectionKind.OTHER_LOGINS)) + others
        return listOf(PickerRow.Section(SectionKind.MATCHES)) + matches + unlocks + rest
    }
    val all = grouped(vaults.map { it.logins })
    if (matches.isEmpty() && hasLabel) return listOf(PickerRow.Section(SectionKind.NO_MATCHES)) + unlocks + all
    return unlocks + PickerRow.Section(SectionKind.ALL_LOGINS) + all
}

/** Each vault's logins as rows: a group for each that has any, or plain rows when only one is open. */
private fun grouped(vaults: List<List<AutofillLogin>>): List<PickerRow> {
    if (vaults.size < 2) return vaults.flatten().map { PickerRow.Login(it, vault = null, last = false) }
    return vaults.flatMapIndexed { vault, own ->
        if (own.isEmpty()) emptyList()
        else listOf(PickerRow.VaultName(vault)) + own.mapIndexed { i, login -> PickerRow.Login(login, vault, i == own.lastIndex) }
    }
}

/** Where a new login starts: the open vault that already has a login for the page, else the one used last. */
internal fun vaultForNew(open: List<OpenVault>): OpenVault? =
    open.firstOrNull { it.matches.isNotEmpty() } ?: open.firstOrNull()
