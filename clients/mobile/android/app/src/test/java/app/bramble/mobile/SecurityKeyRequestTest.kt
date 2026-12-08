package app.bramble.mobile

import com.yubico.yubikit.core.fido.CtapException
import com.yubico.yubikit.fido.client.AuthInvalidClientError
import com.yubico.yubikit.fido.client.ClientError
import com.yubico.yubikit.fido.client.PinRequiredClientError
import java.io.IOException
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// Host-JVM test for the security key plugin's pure half: the WebAuthn options it hands yubikit,
// what it reads back, how yubikit's refusals become the codes core reads (the desktop's, in
// src-tauri/src/security_key), and when a dropped NFC tap may be tried again. See
// docs/security-keys-mobile.md, section 4.
class SecurityKeyRequestTest {
    private val id = byteArrayOf(1, 2, 3)
    private val salt = byteArrayOf(9, 9)
    private val challenge = byteArrayOf(7)

    @Test
    fun createAsksForAPinGatedNonResidentKeyWithItsSecret() {
        val options = SecurityKeyRequest.createOptions("bramble.sh", "YubiKey", id, salt, listOf(byteArrayOf(6)), challenge)
        assertEquals(mapOf("id" to "bramble.sh", "name" to "Bramble"), options["rp"])
        assertEquals(mapOf("id" to "AQID", "name" to "YubiKey", "displayName" to "YubiKey"), options["user"])
        assertEquals(
            mapOf("residentKey" to "discouraged", "userVerification" to "required"),
            options["authenticatorSelection"],
        )
        assertEquals(listOf(mapOf("type" to "public-key", "id" to "Bg")), options["excludeCredentials"])
        assertEquals(mapOf("prf" to mapOf("eval" to mapOf("first" to "CQk"))), options["extensions"])
    }

    @Test
    fun createWithNothingToExcludeSendsNoList() {
        val options = SecurityKeyRequest.createOptions("bramble.sh", "YubiKey", id, salt, emptyList(), challenge)
        assertFalse(options.containsKey("excludeCredentials"))
    }

    @Test
    fun readGivesEveryKeyItsOwnSalt() {
        val options = SecurityKeyRequest.readOptions(
            "bramble.sh",
            listOf(id to byteArrayOf(4), byteArrayOf(5) to byteArrayOf(8)),
            salt,
            "preferred",
            challenge,
        )
        assertEquals("preferred", options["userVerification"])
        assertEquals(
            listOf(mapOf("type" to "public-key", "id" to "AQID"), mapOf("type" to "public-key", "id" to "BQ")),
            options["allowCredentials"],
        )
        assertEquals(
            mapOf(
                "prf" to mapOf(
                    "eval" to mapOf("first" to "CQk"),
                    "evalByCredential" to mapOf("AQID" to mapOf("first" to "BA"), "BQ" to mapOf("first" to "CA")),
                ),
            ),
            options["extensions"],
        )
    }

    @Test
    fun readsTheSecretAndWhetherTheKeyCanKeepOne() {
        val made = mapOf("prf" to mapOf("enabled" to true))
        assertEquals(true, SecurityKeyRequest.prfEnabled(made))
        assertNull(SecurityKeyRequest.prfFirst(made))
        val read = mapOf("prf" to mapOf("results" to mapOf("first" to "CQk")))
        assertArrayEquals(salt, SecurityKeyRequest.prfFirst(read))
        assertNull(SecurityKeyRequest.prfEnabled(emptyMap<String, Any>()))
    }

    @Test
    fun uvIsTheAuthenticatorDataFlag() {
        val data = ByteArray(37)
        data[32] = 0x05
        assertTrue(SecurityKeyRequest.userVerified(data))
        data[32] = 0x01
        assertFalse(SecurityKeyRequest.userVerified(data))
        assertFalse(SecurityKeyRequest.userVerified(ByteArray(10)))
    }

    @Test
    fun aWrongPinSaysHowManyTriesAreLeft() {
        val wrong = AuthInvalidClientError(CtapException(CtapException.ERR_PIN_INVALID), AuthInvalidClientError.AuthType.PIN, 6)
        val failure = SecurityKeyFailures.of(wrong)
        assertEquals("PinWrong", failure.code)
        assertEquals(6, failure.attemptsLeft)
    }

    @Test
    fun ctapPinTroubleKeepsItsOwnCode() {
        fun code(error: Byte) = SecurityKeyFailures.of(ClientError(ClientError.Code.BAD_REQUEST, CtapException(error))).code
        assertEquals("PinAuthBlocked", code(CtapException.ERR_PIN_AUTH_BLOCKED))
        assertEquals("PinBlocked", code(CtapException.ERR_PIN_BLOCKED))
        assertEquals("PinNotSet", code(CtapException.ERR_PIN_NOT_SET))
        assertEquals("PinPolicy", code(CtapException.ERR_PIN_POLICY_VIOLATION))
        assertEquals("AlreadyAdded", code(CtapException.ERR_CREDENTIAL_EXCLUDED))
        assertEquals("PinWrong", code(CtapException.ERR_PIN_INVALID))
        assertEquals("PinRequired", SecurityKeyFailures.of(PinRequiredClientError()).code)
    }

    @Test
    fun anExcludedKeyIsAlreadyAddedHoweverYubikitSaysIt() {
        assertEquals("AlreadyAdded", SecurityKeyFailures.of(ClientError(ClientError.Code.DEVICE_INELIGIBLE, "excluded")).code)
    }

    @Test
    fun aKeyThatMatchedNothingOrTimedOutIsWebAuthnsNotAllowed() {
        for (error in listOf(CtapException.ERR_NO_CREDENTIALS, CtapException.ERR_OPERATION_DENIED, CtapException.ERR_KEEPALIVE_CANCEL)) {
            assertEquals("NotAllowedError", SecurityKeyFailures.of(CtapException(error)).code)
        }
        assertEquals("NotAllowedError", SecurityKeyFailures.of(ClientError(ClientError.Code.TIMEOUT, "slow")).code)
    }

    @Test
    fun anythingElseKeepsItsMessageAndNoCode() {
        val failure = SecurityKeyFailures.of(IllegalStateException("the key went quiet"))
        assertNull(failure.code)
        assertEquals("the key went quiet", failure.message)
    }

    @Test
    fun aLostConnectionSaysSoInPlainWords() {
        // Android's own words for it are "Transceive failed".
        val failure = SecurityKeyFailures.of(ClientError(ClientError.Code.OTHER_ERROR, IOException("Transceive failed")))
        assertNull(failure.code)
        assertEquals("Lost the key. Try again.", failure.message)
    }

    @Test
    fun overNfcAnyBrokenLinkIsADroppedTap() {
        assertTrue(SecurityKeyFailures.dropped(IOException("Transceive failed")))
        assertTrue(SecurityKeyFailures.dropped(ClientError(ClientError.Code.OTHER_ERROR, IOException("Tag was lost."))))
        assertFalse(SecurityKeyFailures.dropped(CtapException(CtapException.ERR_PIN_INVALID)))
    }

    @Test
    fun aDroppedTapIsTriedAgainOnlyWhileThePinCounterHeld() {
        // The PIN went through and was right (the counter is back at full), or never went through.
        assertTrue(SecurityKeyFailures.tryAgainAfterDrop(before = 8, now = 8))
        // The count fell: the key took the PIN and refused it. Sending it again would spend another.
        assertFalse(SecurityKeyFailures.tryAgainAfterDrop(before = 8, now = 7))
    }
}
