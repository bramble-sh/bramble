package app.bramble.mobile

import android.os.Build
import androidx.annotation.RequiresApi
import com.yubico.yubikit.core.fido.CtapException
import com.yubico.yubikit.fido.client.AuthInvalidClientError
import com.yubico.yubikit.fido.client.ClientError
import com.yubico.yubikit.fido.client.PinRequiredClientError
import java.util.Base64

// The security key plugin's pure half, free of android.* so the host-JVM tests run it: the WebAuthn
// options handed to yubikit (its JSON form, base64url), what comes back, and the refusals as the
// codes core reads. SecurityKeyPlugin does the talking to the key. See docs/security-keys-mobile.md.

@RequiresApi(Build.VERSION_CODES.O)
object SecurityKeyRequest {
    fun createOptions(
        rpId: String,
        userName: String,
        userId: ByteArray,
        salt: ByteArray,
        exclude: List<ByteArray>,
        challenge: ByteArray,
    ): Map<String, Any> = buildMap {
        put("rp", mapOf("id" to rpId, "name" to "Bramble"))
        put("user", mapOf("id" to b64(userId), "name" to userName, "displayName" to userName))
        put("challenge", b64(challenge))
        put("pubKeyCredParams", listOf(mapOf("type" to "public-key", "alg" to -7)))
        put("authenticatorSelection", mapOf("residentKey" to "discouraged", "userVerification" to "required"))
        put("attestation", "none")
        if (exclude.isNotEmpty()) put("excludeCredentials", exclude.map(::descriptor))
        put("extensions", mapOf("prf" to mapOf("eval" to mapOf("first" to b64(salt)))))
    }

    /** One read for every key in `allow`, each with its own salt, so any of them answers one tap. */
    fun readOptions(
        rpId: String,
        allow: List<Pair<ByteArray, ByteArray>>,
        salt: ByteArray,
        userVerification: String,
        challenge: ByteArray,
    ): Map<String, Any> = mapOf(
        "challenge" to b64(challenge),
        "rpId" to rpId,
        "allowCredentials" to allow.map { descriptor(it.first) },
        "userVerification" to userVerification,
        "extensions" to mapOf(
            "prf" to mapOf(
                "eval" to mapOf("first" to b64(salt)),
                "evalByCredential" to allow.associate { (id, own) -> b64(id) to mapOf("first" to b64(own)) },
            ),
        ),
    )

    /** What a browser would sign for bramble.sh. No server checks it: only the PRF output is used. */
    fun clientDataJson(type: String, rpId: String, challenge: ByteArray): ByteArray =
        """{"type":"$type","challenge":"${b64(challenge)}","origin":"https://$rpId","crossOrigin":false}"""
            .toByteArray()

    fun prfFirst(extensions: Map<String, *>): ByteArray? =
        ((prf(extensions)?.get("results") as? Map<*, *>)?.get("first") as? String)?.let(::unb64)

    fun prfEnabled(extensions: Map<String, *>): Boolean? = prf(extensions)?.get("enabled") as? Boolean

    fun userVerified(authenticatorData: ByteArray): Boolean =
        authenticatorData.size > 32 && authenticatorData[32].toInt() and 0x04 != 0

    private fun prf(extensions: Map<String, *>) = extensions["prf"] as? Map<*, *>

    private fun descriptor(id: ByteArray) = mapOf("type" to "public-key", "id" to b64(id))

    private fun b64(bytes: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    private fun unb64(s: String) = Base64.getUrlDecoder().decode(s)
}

/** A refusal as core reads it: `code` null means none of core's, so only the message is shown. */
class KeyFailure(val code: String?, override val message: String, val attemptsLeft: Int? = null) : Exception(message)

object SecurityKeyFailures {
    fun notAllowed() = KeyFailure("NotAllowedError", "The security key prompt was cancelled or timed out.")

    fun wrongPin(attemptsLeft: Int?) = KeyFailure("PinWrong", "Wrong PIN.", attemptsLeft)

    fun pinNotSet() = KeyFailure("PinNotSet", "This key has no PIN yet. Choose one to add it.")

    fun pinRequired() = KeyFailure("PinRequired", "Enter your security key's PIN.")

    fun of(error: Throwable): KeyFailure {
        if (error is KeyFailure) return error
        if (error is AuthInvalidClientError && error.authType == AuthInvalidClientError.AuthType.PIN) {
            return wrongPin(error.retries)
        }
        if (error is PinRequiredClientError) return pinRequired()
        causes(error).firstNotNullOfOrNull { (it as? CtapException)?.let { ctap -> ctap(ctap.ctapError) } }
            ?.let { return it }
        if (error is ClientError) {
            when (error.errorCode) {
                ClientError.Code.DEVICE_INELIGIBLE -> return alreadyAdded()
                ClientError.Code.TIMEOUT -> return notAllowed()
                else -> {}
            }
        }
        if (dropped(error)) return KeyFailure(null, "Lost the key. Try again.")
        return KeyFailure(null, error.message ?: error.javaClass.simpleName)
    }

    /** The link to the key broke (Android's TagLostException is one kind). Over NFC that is a
     * tap that slipped, and the request waits for the next. */
    fun dropped(error: Throwable): Boolean = causes(error).any { it is java.io.IOException }

    /** Before a dropped tap's request is sent again: only if the key's PIN counter held since the
     * request began. A count that fell means the key took the PIN and refused it. */
    fun tryAgainAfterDrop(before: Int, now: Int): Boolean = now >= before

    private fun ctap(code: Byte): KeyFailure? = when (code) {
        CtapException.ERR_PIN_INVALID -> wrongPin(null)
        CtapException.ERR_PIN_BLOCKED ->
            KeyFailure("PinBlocked", "This key's PIN is blocked. Reset the key to use it again.")
        CtapException.ERR_PIN_AUTH_BLOCKED ->
            KeyFailure("PinAuthBlocked", "Take the key away, then try again.")
        CtapException.ERR_PIN_NOT_SET -> pinNotSet()
        CtapException.ERR_PIN_POLICY_VIOLATION ->
            KeyFailure("PinPolicy", "Your key doesn't accept that PIN. Try a longer one.")
        CtapException.ERR_CREDENTIAL_EXCLUDED -> alreadyAdded()
        // Nothing matched, the touch never came, or the key refused: WebAuthn says NotAllowed for
        // all of them, deliberately, and so does core's copy.
        CtapException.ERR_NO_CREDENTIALS,
        CtapException.ERR_OPERATION_DENIED,
        CtapException.ERR_USER_ACTION_TIMEOUT,
        CtapException.ERR_ACTION_TIMEOUT,
        CtapException.ERR_KEEPALIVE_CANCEL,
        CtapException.ERR_NOT_ALLOWED,
        -> notAllowed()
        else -> null
    }

    private fun alreadyAdded() = KeyFailure("AlreadyAdded", "This key is already added to this vault.")

    private fun causes(error: Throwable) = generateSequence(error) { it.cause.takeIf { cause -> cause !== it } }
}
