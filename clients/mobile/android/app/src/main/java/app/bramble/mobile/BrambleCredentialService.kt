package app.bramble.mobile

import android.os.Build
import android.os.CancellationSignal
import android.os.OutcomeReceiver
import androidx.annotation.RequiresApi
import androidx.credentials.exceptions.ClearCredentialException
import androidx.credentials.exceptions.CreateCredentialException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.provider.AuthenticationAction
import androidx.credentials.provider.BeginCreateCredentialRequest
import androidx.credentials.provider.BeginCreateCredentialResponse
import androidx.credentials.provider.BeginCreatePublicKeyCredentialRequest
import androidx.credentials.provider.BeginGetCredentialRequest
import androidx.credentials.provider.BeginGetCredentialResponse
import androidx.credentials.provider.BeginGetPublicKeyCredentialOption
import androidx.credentials.provider.CreateEntry
import androidx.credentials.provider.CredentialProviderService
import androidx.credentials.provider.ProviderClearCredentialStateRequest
import org.json.JSONObject

// Bramble's passkey provider for the Android Credential Manager (API 34+). The system pulls
// at request time: onBeginGet returns the passkeys we hold for the request (each as an entry
// backed by a PendingIntent into an unlock+sign Activity), and onBeginCreate offers a "save to
// Bramble" entry whose PendingIntent mints + persists. The heavy work (unlock, native crypto)
// runs in those Activities, not here - mirroring BrambleAutofillService. Passwords stay on the
// classic AutofillService; this handles passkeys only.
//
// SKELETON (step 1): registers the provider so it appears in Settings and the system binds it,
// but offers nothing yet. Assertion (step 2) and registration (step 3) fill these in.
@RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
class BrambleCredentialService : CredentialProviderService() {

    override fun onBeginGetCredentialRequest(
        request: BeginGetCredentialRequest,
        cancellationSignal: CancellationSignal,
        callback: OutcomeReceiver<BeginGetCredentialResponse, GetCredentialException>,
    ) {
        val wantsPasskey = request.beginGetCredentialOptions.any { it is BeginGetPublicKeyCredentialOption }
        if (!wantsPasskey || !VaultReader.hasVault(this)) {
            callback.onResult(BeginGetCredentialResponse())
            return
        }
        // Locked: the vaults are encrypted, so we can't enumerate passkeys here. Offer one unlock
        // action; CredentialFulfillActivity then returns the matching passkeys as entries (the system
        // then renders the picker, and picking one signs).
        callback.onResult(
            BeginGetCredentialResponse(
                authenticationActions = listOf(AuthenticationAction(getString(R.string.app_name), CredentialFulfillActivity.listPendingIntent(this, null))),
            ),
        )
    }

    override fun onBeginCreateCredentialRequest(
        request: BeginCreateCredentialRequest,
        cancellationSignal: CancellationSignal,
        callback: OutcomeReceiver<BeginCreateCredentialResponse, CreateCredentialException>,
    ) {
        if (request !is BeginCreatePublicKeyCredentialRequest || !VaultReader.hasVault(this) ||
            PasskeyPolicy.isReservedRpId(createRpId(request.requestJson))
        ) {
            callback.onResult(BeginCreateCredentialResponse())
            return
        }
        // Offer "Save passkey in Bramble"; the PendingIntent unlocks, mints, and persists.
        callback.onResult(
            BeginCreateCredentialResponse(
                createEntries = listOf(CreateEntry(getString(R.string.app_name), CredentialFulfillActivity.createPendingIntent(this))),
            ),
        )
    }

    private fun createRpId(requestJson: String): String =
        runCatching { JSONObject(requestJson).optJSONObject("rp")?.optString("id", "") }.getOrNull().orEmpty()

    override fun onClearCredentialStateRequest(
        request: ProviderClearCredentialStateRequest,
        cancellationSignal: CancellationSignal,
        callback: OutcomeReceiver<Void?, ClearCredentialException>,
    ) {
        // Nothing cached outside the vault to clear.
        callback.onResult(null)
    }
}
