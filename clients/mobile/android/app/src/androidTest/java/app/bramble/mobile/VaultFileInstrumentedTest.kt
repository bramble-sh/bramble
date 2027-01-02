package app.bramble.mobile

import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import uniffi.vault_crypto.CryptoException

/**
 * Reading a vault file on the device, through the real uniffi binding. The Rust tests run every
 * shared case; this proves the phone runs that code and gets its bytes back whole.
 */
@RunWith(AndroidJUnit4::class)
class VaultFileInstrumentedTest {

    /** A real vault: a password slot, a recovery slot and no entries yet. */
    private val real = Base64.decode(
        "VkxUMQICAQB8NJOLV2EGI1dxkpzJrr1Y0gnGgMLSu6Myncco1F0gB00tlGzLsYZ8dOn7PN9XVL423S/3DY3O" +
            "onanRFHv8OmTCwJ65rKVHi+VHs5cfsjAZe9IDjgG+PekhusgFQaG82TsDqqQpVcXPOdVyQdXxQ4ZSxfWFy2m" +
            "DMS1xNSuTgMAfNNWSO6CSxPsNogcrceAAKcpKUgoVInZIzXynMRd0xezUvuZrEbtr2AIt1YDwneRgb7rvDbJ" +
            "ntJH4tnG49is8H2D5MJaxFTZeZf6Pacn+ioSKM9tiI3KmOqZ6RUYJTUFBtoUq0dYnSnvA8TuNfCJeOTxjXKr" +
            "VPJRR+0LJj08fns/j4gYRYDcdCmlQ/LcQuhHQ3Yz0sBBFitNgH7BpETQb8jJ1vkIgrOvjxLrqMwC+mcXheFA" +
            "gFxy",
        Base64.DEFAULT,
    )

    /** Kind 0x04 takes the master password and a second factor, which this reader can't open. */
    private val twoFactorSlot = byteArrayOf(0x04, 0x00, 193.toByte()) + ByteArray(193) { 0x01 }

    @Test
    fun readsARealVault() {
        val blob = decodeVaultBlob(real)
        val slot = blob.passwordSlot!!
        // The slot's fields sit one after another from byte 9: header, kind and length come first.
        assertArrayEquals(
            real.copyOfRange(9, 9 + 124),
            slot.slotId + slot.salt + slot.verifier + slot.wrapIv + slot.wrappedVek,
        )
        assertEquals(listOf(16, 16, 32, 12, 48), listOf(slot.slotId, slot.salt, slot.verifier, slot.wrapIv, slot.wrappedVek).map { it.size })
        assertEquals(12, blob.entriesIv.size)
        assertArrayEquals(real.copyOfRange(real.size - 58, real.size), blob.entriesIv + blob.entriesCiphertext)
    }

    @Test
    fun skipsATwoFactorSlotAheadOfThePasswordSlot() {
        val mixed = real.copyOfRange(0, 5) + byteArrayOf(3) + twoFactorSlot + real.copyOfRange(6, real.size)
        val blob = decodeVaultBlob(mixed)
        assertArrayEquals(decodeVaultBlob(real).passwordSlot!!.slotId, blob.passwordSlot!!.slotId)
        assertArrayEquals(decodeVaultBlob(real).entriesCiphertext, blob.entriesCiphertext)
    }

    @Test
    fun aVaultWithOnlyATwoFactorSlotHasNoPasswordSlot() {
        val entries = ByteArray(12) { 0x02 } + ByteArray(20) { 0x03 }
        val blob = decodeVaultBlob(verifierPrefix() + byteArrayOf(1) + twoFactorSlot + entries)
        assertNull(blob.passwordSlot)
        assertArrayEquals(ByteArray(20) { 0x03 }, blob.entriesCiphertext)
    }

    @Test
    fun aBadFileThrowsWhatTheScreensCatch() {
        for (bad in listOf(ByteArray(0), real.copyOfRange(0, 100), ByteArray(200) { 0x7f })) {
            assertThrows(CryptoException::class.java) { decodeVaultBlob(bad) }
        }
    }
}
