package app.bramble.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

// Host-JVM test for which vault Bramble's autofill screens open, and what their menu lists.
class AutofillVaultTest {
    private val listed = listOf("v1", "v2")

    @Test
    fun opensTheVaultUnlockedLast() {
        assertEquals("v2", AutofillVault.choose(listed, "v1", Opened("v1", 1), Opened("v2", 2)))
        assertEquals("v1", AutofillVault.choose(listed, "v2", Opened("v1", 3), Opened("v2", 2)))
        assertEquals("v2", AutofillVault.choose(listed, "v1", null, Opened("v2", 2)))
        assertEquals("v1", AutofillVault.choose(listed, "v2", Opened("v1", 1), null))
    }

    @Test
    fun fallsBackToTheAppsVault() {
        assertEquals("v1", AutofillVault.choose(listed, "v1", null, null))
        assertEquals("v1", AutofillVault.choose(listed, "v1", Opened("gone", 9), Opened("hidden", 8)))
        assertNull(AutofillVault.choose(emptyList(), null, null, null))
    }

    @Test
    fun ordersTheOpenVaultsByLastUse() {
        val live = listOf(LiveVault("v1", "k1", 10), LiveVault("v2", "k2", 30), LiveVault("v3", "k3", 20))
        assertEquals(listOf("v2", "v3", "v1"), AutofillVault.inOrder(live, null).map { it.id })
        assertEquals("the one unlocked last leads", listOf("v1", "v2", "v3"), AutofillVault.inOrder(live, "v1").map { it.id })
        assertEquals("unless it is closed", listOf("v2", "v3", "v1"), AutofillVault.inOrder(live, "v4").map { it.id })
    }

    @Test
    fun listsWhatThePickerLists() {
        val vaults = listOf(
            RegistryVault("a", "", 1, null, hidden = false),
            RegistryVault("b", "Work", 2, "sky", hidden = false),
            RegistryVault("c", "Old", 3, null, hidden = true),
        )
        assertEquals(listOf("a", "b"), AutofillVault.listed(vaults).map { it.id })
        val onlyHidden = listOf(RegistryVault("c", "Old", 3, null, hidden = true))
        assertEquals(listOf("c"), AutofillVault.listed(onlyHidden).map { it.id })
    }

    @Test
    fun namesVaultsAsTheAppDoes() {
        assertEquals("Work", RegistryVault("b", "  Work ", 2, null, false).name(0))
        assertEquals("Vault 3", RegistryVault("a", " ", 3, null, false).name(0))
        assertEquals("Vault 2", RegistryVault("a", "", null, null, false).name(1))
    }
}
