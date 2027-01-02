package app.bramble.mobile

// The Rust core holds one key per open vault for the whole :autofill process, which several requests
// can want at once: the service reading a vault for a form, and the screens. Each holds the vaults it
// uses, and a vault's key goes when the last of them lets go of it.
internal object CoreSession {

    interface Core {
        fun unlock(vekB64: String, vaultId: String?)
        fun export(vaultId: String?): String
        fun close(vaultId: String?)
    }

    private val native = object : Core {
        override fun unlock(vekB64: String, vaultId: String?) = uniffi.vault_crypto.unlockWithVek(vekB64, vaultId)
        override fun export(vaultId: String?): String = uniffi.vault_crypto.exportVek(vaultId)
        override fun close(vaultId: String?) = uniffi.vault_crypto.closeVault(vaultId)
    }

    private val holders = HashMap<String?, Int>()

    /** Opens [vaultId] until a matching [release]. */
    fun hold(vekB64: String, vaultId: String?, core: Core = native): Unit = synchronized(this) {
        core.unlock(vekB64, vaultId)
        holders[vaultId] = (holders[vaultId] ?: 0) + 1
    }

    fun release(vaultId: String?, core: Core = native): Unit = synchronized(this) {
        val left = (holders[vaultId] ?: return) - 1
        if (left > 0) {
            holders[vaultId] = left
        } else {
            holders.remove(vaultId)
            core.close(vaultId)
        }
    }

    /** Holds [vaultId] for [read] alone. */
    fun <T> borrow(vekB64: String, vaultId: String?, core: Core = native, read: () -> T): T {
        hold(vekB64, vaultId, core)
        try {
            return read()
        } finally {
            release(vaultId, core)
        }
    }

    /** The key a master-password unlock just left in the core, which keeps it only for those who hold
     * the vault. */
    fun takeKey(vaultId: String?, core: Core = native): String = synchronized(this) {
        try {
            core.export(vaultId)
        } finally {
            if (vaultId !in holders) core.close(vaultId)
        }
    }
}
