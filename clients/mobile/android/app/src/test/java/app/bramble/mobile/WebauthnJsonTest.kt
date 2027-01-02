package app.bramble.mobile

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import uniffi.vault_crypto.PasskeyPrfOutput

// Host-JVM test over the cases the extension's webauthn-json.ts runs too, so a site gets the same
// answer from either.
class WebauthnJsonTest {
    private val vectors = Vectors.load("clients/extension/src/background/webauthn-json.vectors.json")

    private fun cases(name: String) = vectors.getJSONArray(name).objects().also { assertTrue(it.isNotEmpty()) }

    private fun JSONObject.text(name: String): String? = opt(name) as? String

    private fun prfOutput(input: JSONObject): PasskeyPrfOutput? =
        input.optJSONObject("prf")?.let { prf -> prf.text("first")?.let { PasskeyPrfOutput(it, prf.text("second")) } }

    // Members in any order.
    private fun plain(v: Any?): Any? = when (v) {
        is JSONObject -> v.keys().asSequence().associateWith { plain(v.opt(it)) }
        is JSONArray -> (0 until v.length()).map { plain(v.opt(it)) }
        is Int -> v.toLong()
        else -> v
    }

    private fun assertSame(case: JSONObject, got: String) =
        assertEquals(case.getString("name"), plain(case.getJSONObject("response")), plain(JSONObject(got)))

    @Test
    fun clientData() {
        for (case in cases("clientData")) {
            val want = Vectors.expected(case, "json") as String? ?: continue
            val got = WebauthnJson.clientDataJson(
                case.getString("type"), case.getString("challenge"), case.getString("origin"),
            )
            // Member order matters to a site that compares the text. org.json escapes "/", which
            // the origins Android builds this for (android:apk-key-hash:) never contain.
            assertEquals(case.getString("name"), want, got.replace("\\/", "/"))
        }
    }

    @Test
    fun registrations() {
        for (case in cases("registrations")) {
            val input = case.getJSONObject("input")
            assertSame(
                case,
                WebauthnJson.registrationResponseJson(
                    credentialIdStdB64 = input.getString("credentialId"),
                    attestationObjectStdB64 = input.getString("attestationObject"),
                    authenticatorDataStdB64 = input.getString("authenticatorData"),
                    publicKeyStdB64 = input.getString("publicKey"),
                    clientDataJson = input.getString("clientDataJson"),
                    prf = if (input.has("prf")) WebauthnJson.prfCreateResult(prfOutput(input)) else null,
                    credProps = input.opt("credProps") == true,
                ),
            )
        }
    }

    @Test
    fun authentications() {
        for (case in cases("authentications")) {
            val input = case.getJSONObject("input")
            assertSame(
                case,
                WebauthnJson.authenticationResponseJson(
                    credentialIdStdB64 = input.getString("credentialId"),
                    authenticatorDataStdB64 = input.getString("authenticatorData"),
                    signatureStdB64 = input.getString("signature"),
                    userHandleStdB64 = input.text("userHandle"),
                    clientDataJson = input.getString("clientDataJson"),
                    prf = prfOutput(input)?.let { WebauthnJson.prfGetResult(it) },
                ),
            )
        }
    }
}
