package app.bramble.mobile

// Which vault Bramble's autofill screens open, and the vaults their menu offers
// (docs/multiple-vaults.md). The Android peer of iOS's chooseCopy: the vault unlocked last, in the
// app or on one of these screens, else the app's active vault. Every vault's file is here, so a
// screen can open any of them.

/** A vault in the app's registry, as these screens read it. */
class RegistryVault(val id: String, val label: String, val number: Int?, val color: String?, val hidden: Boolean) {
    /** Its name as the app shows it: its label, else "Vault N" (displayLabel in vault-registry.ts). */
    fun name(index: Int): String = label.trim().ifEmpty { "Vault ${number ?: (index + 1)}" }
}

/** A vault and when it was last unlocked, in milliseconds. */
class Opened(val vaultId: String, val at: Long)

object AutofillVault {
    /** The vault unlocked last, in the app or on these screens, while the picker lists it; else the
     * app's active vault. */
    fun choose(listed: List<String>, active: String?, app: Opened?, screen: Opened?): String? =
        listOfNotNull(app, screen).filter { it.vaultId in listed }.maxByOrNull { it.at }?.vaultId ?: active

    /** The vaults the picker lists: all but those combined into another, or all of them when that
     * leaves none (listedVaults in vault-registry.ts). */
    fun listed(vaults: List<RegistryVault>): List<RegistryVault> = vaults.filter { !it.hidden }.ifEmpty { vaults }
}
