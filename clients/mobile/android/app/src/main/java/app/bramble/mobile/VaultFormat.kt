package app.bramble.mobile

import java.nio.ByteBuffer
import uniffi.vault_crypto.VaultFilePasswordSlot
import uniffi.vault_crypto.readVaultFile

// The VLT1 v2 container as the autofill provider needs it: the master-password slot (for
// master-password unlock) and the VEK-encrypted entries blob (decrypted after unlock). The Rust
// core reads it (vault_file.rs); all writing stays in vault-format.ts. See docs/vault-format.md.

typealias PasswordSlot = VaultFilePasswordSlot

/** A decoded vault: the password slot (if any) and the VEK-encrypted entries blob. */
class VaultBlob(
    val passwordSlot: PasswordSlot?,
    val entriesIv: ByteArray,
    val entriesCiphertext: ByteArray,
)

/** Magic+version bytes that bind a verifier to this format version (= verifierPrefix()). */
fun verifierPrefix(): ByteArray = "VLT1".toByteArray(Charsets.US_ASCII) + byteArrayOf(0x02)

/** Parse a VLT1 v2 blob. Throws CryptoException on a bad one. */
fun decodeVaultBlob(bytes: ByteArray): VaultBlob {
    // A direct buffer, which Rust reads in place. Its position stays at 0: duplicate() has its own.
    val file = readVaultFile(ByteBuffer.allocateDirect(bytes.size).apply { duplicate().put(bytes) })
    return VaultBlob(file.passwordSlot, file.entriesIv, bytes.copyOfRange(file.entriesStart.toInt(), bytes.size))
}
