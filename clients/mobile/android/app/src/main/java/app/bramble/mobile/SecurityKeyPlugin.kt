package app.bramble.mobile

import android.content.Context
import android.content.pm.PackageManager
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.nfc.NfcAdapter
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import androidx.annotation.RequiresApi
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.yubico.yubikit.android.YubiKitManager
import com.yubico.yubikit.android.transport.nfc.NfcConfiguration
import com.yubico.yubikit.android.transport.nfc.NfcNotAvailable
import com.yubico.yubikit.android.transport.nfc.NfcYubiKeyDevice
import com.yubico.yubikit.android.transport.usb.DeviceFilter
import com.yubico.yubikit.android.transport.usb.UsbConfiguration
import com.yubico.yubikit.android.transport.usb.UsbYubiKeyDevice
import com.yubico.yubikit.core.Transport
import com.yubico.yubikit.core.YubiKeyDevice
import com.yubico.yubikit.core.application.CommandState
import com.yubico.yubikit.core.fido.CtapException
import com.yubico.yubikit.core.fido.FidoConnection
import com.yubico.yubikit.fido.client.Ctap2Client
import com.yubico.yubikit.fido.client.WebAuthnClient
import com.yubico.yubikit.fido.client.clientdata.ClientDataProvider
import com.yubico.yubikit.fido.ctap.ClientPin
import com.yubico.yubikit.fido.ctap.PinUvAuthProtocolV1
import com.yubico.yubikit.fido.ctap.PinUvAuthProtocolV2
import com.yubico.yubikit.fido.webauthn.AuthenticatorAssertionResponse
import com.yubico.yubikit.fido.webauthn.PublicKeyCredential
import com.yubico.yubikit.fido.webauthn.PublicKeyCredentialCreationOptions
import com.yubico.yubikit.fido.webauthn.PublicKeyCredentialRequestOptions
import com.yubico.yubikit.fido.webauthn.SerializationType
import java.io.IOException
import org.json.JSONObject
import java.security.SecureRandom
import java.util.concurrent.Executors

// Security keys over NFC and USB, through yubikit (any FIDO2 key, not only Yubico's; no Play
// Services). The PIN is typed into Bramble's own field and arrives with the request, so it is fixed
// when the button is pressed. The key is looked for only while a request is open: NFC reader mode on
// this activity, and USB keys as Android offers them. See docs/security-keys-mobile.md, section 4.
@CapacitorPlugin(name = "SecurityKey")
class SecurityKeyPlugin : Plugin() {
    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private lateinit var kit: YubiKitManager

    /** The request in flight; one at a time. */
    @Volatile private var open: Request? = null

    override fun load() {
        kit = YubiKitManager(context)
    }

    @PluginMethod
    fun support(call: PluginCall) {
        val pm = context.packageManager
        val reachable = NfcAdapter.getDefaultAdapter(context) != null || pm.hasSystemFeature(PackageManager.FEATURE_USB_HOST)
        val value = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && reachable) "inline" else "none"
        call.resolve(JSObject().put("value", value))
    }

    /** A FIDO-capable USB device is attached. Asks nothing of the user: no permission is needed to list. */
    @PluginMethod
    fun present(call: PluginCall) {
        val usb = context.getSystemService(Context.USB_SERVICE) as? UsbManager
        call.resolve(JSObject().put("value", usb?.deviceList?.values?.any(::hasHidInterface) == true))
    }

    @PluginMethod
    fun create(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return call.reject("Security keys need Android 8.")
        val rpId = call.getString("rpId")
        val userName = call.getString("userName")
        val userId = bytes(call.getString("userIdB64"))
        val salt = bytes(call.getString("saltB64"))
        if (rpId == null || userName == null || userId == null || salt == null) {
            return call.reject("A security key request was missing a field.")
        }
        val exclude = strings(call.getArray("excludeB64")).mapNotNull(::bytes)
        begin(Request(call, call.getString("pin")?.toCharArray(), call.getString("newPin")?.toCharArray()) { ctap, req ->
            add(ctap, req, rpId, userName, userId, salt, exclude)
        })
    }

    @PluginMethod
    fun get(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return call.reject("Security keys need Android 8.")
        val rpId = call.getString("rpId")
        val salt = bytes(call.getString("saltB64"))
        if (rpId == null || salt == null) return call.reject("A security key request was missing a field.")
        val allow = call.getArray("allow").toList<Any>().mapNotNull { entry ->
            val o = entry as? JSONObject ?: return@mapNotNull null
            val id = bytes(o.optString("credentialIdB64")) ?: return@mapNotNull null
            id to (bytes(o.optString("saltB64")) ?: salt)
        }
        val uv = call.getString("userVerification") ?: "preferred"
        begin(Request(call, call.getString("pin")?.toCharArray(), null) { ctap, req ->
            read(ctap, req, rpId, allow, salt, uv)
        })
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        open?.let { finish(it, SecurityKeyFailures.notAllowed()) }
        call.resolve()
    }

    override fun handleOnPause() {
        // Reader mode belongs to a resumed activity; Android drops it anyway once we leave.
        if (open != null) kit.stopNfcDiscovery(activity)
        super.handleOnPause()
    }

    override fun handleOnResume() {
        super.handleOnResume()
        if (open != null) startNfc()
    }

    override fun handleOnDestroy() {
        open?.let { finish(it, SecurityKeyFailures.notAllowed()) }
        worker.shutdown()
        super.handleOnDestroy()
    }

    /** One request from the call to its answer, across however many taps it takes. */
    private inner class Request(
        val call: PluginCall,
        val pin: CharArray?,
        val newPin: CharArray?,
        val run: (Ctap2Client, Request) -> JSObject,
    ) {
        /** What a key asking for a touch is told: touch-again for an add's second step over USB. */
        @Volatile var touch = "touch"
        val state = object : CommandState() {
            override fun onKeepAliveStatus(status: Byte) {
                if (status == STATUS_UPNEEDED) emit(touch)
            }
        }

        /** The touch prompt is for USB: over NFC the tap is the touch. NFC requests pass no
         * CommandState, which keeps them on CTAP's plain form, the one tested on devices. */
        @Volatile var overUsb = false

        fun commandState(): CommandState? = if (overUsb) state else null

        /** The key's PIN retry counter when this request first reached it. */
        var retriesBefore: Int? = null

        /** An add's new credential, when the tap dropped before its secret was read. */
        var made: ByteArray? = null

        /** The new PIN went onto the key, so it is the PIN from here on. */
        var pinSet = false

        /** The NFC key last held to the phone, to keep reader mode until it leaves. */
        @Volatile var tag: NfcYubiKeyDevice? = null

        @Volatile var finished = false
        var working = false
        val timeout = Runnable { finish(this, SecurityKeyFailures.notAllowed()) }
    }

    private fun begin(req: Request) {
        synchronized(this) {
            if (open != null) {
                return req.call.reject("Another security key request is still open.", "Busy")
            }
            open = req
        }
        emit("hold")
        main.post {
            main.postDelayed(req.timeout, TIMEOUT_MS)
            kit.startUsbDiscovery(UsbConfiguration().setDeviceFilter(FidoUsbFilter)) { device -> reached(req, device) }
            startNfc()
        }
    }

    private fun startNfc() {
        val req = open ?: return
        try {
            // Skips Android's read of the key's NDEF record (a yubico.com link) on every tap, which
            // made each tap slower.
            kit.startNfcDiscovery(NfcConfiguration().timeout(NFC_COMMAND_TIMEOUT_MS).skipNdefCheck(true), activity) { device -> reached(req, device) }
        } catch (e: NfcNotAvailable) {
            // NFC off or missing: a USB key still works, and the request waits for one.
            Log.i(TAG, "NFC not available (disabled=${e.isDisabled})")
        }
    }

    /** A key turned up. NFC hands it over on a thread of its own, where it has to be used; USB on
     * the main thread, which must not wait for a touch. */
    private fun reached(req: Request, device: YubiKeyDevice) {
        if (device is UsbYubiKeyDevice && !device.supportsConnection(FidoConnection::class.java)) return
        val work = Runnable { attempt(req, device) }
        if (Looper.myLooper() == Looper.getMainLooper()) worker.execute(work) else work.run()
    }

    private fun attempt(req: Request, device: YubiKeyDevice) {
        synchronized(req) {
            if (req.finished || req.working) return
            req.working = true
        }
        if (device is NfcYubiKeyDevice) req.tag = device
        req.overUsb = device.transport == Transport.USB
        try {
            val answer = WebAuthnClient.create(device, null).use { client ->
                val ctap = client as? Ctap2Client
                    ?: throw KeyFailure(null, "This key can't unlock Bramble. It needs FIDO2.")
                guardPin(ctap, req)
                req.run(ctap, req)
            }
            // After the connection is closed: waiting for an NFC key to leave opens one of its own.
            finish(req, answer)
        } catch (e: Throwable) {
            if (e is NextTap) {
                emit("hold-again")
                return
            }
            Log.w(TAG, "request over ${device.transport} failed: ${describe(e)}")
            if (device.transport == Transport.NFC && SecurityKeyFailures.dropped(e)) {
                // The key moved off the phone mid-request. Same request, next tap.
                emit("hold-still")
            } else if (device.transport == Transport.USB && e is IOException && !req.finished) {
                // Pulled out mid-request, as the desktop reads it.
                finish(req, SecurityKeyFailures.notAllowed())
            } else {
                finish(req, SecurityKeyFailures.of(e))
            }
        } finally {
            synchronized(req) { req.working = false }
        }
    }

    /** Reads the PIN counter, which needs no PIN, so a dropped tap never spends a second try on a
     * PIN the key already refused. */
    private fun guardPin(ctap: Ctap2Client, req: Request) {
        if (!ctap.isPinConfigured) return
        val session = ctap.session
        val protocol = if (session.cachedInfo.pinUvAuthProtocols.contains(2)) PinUvAuthProtocolV2() else PinUvAuthProtocolV1()
        val now = ClientPin(session, protocol).pinRetries.count
        val before = req.retriesBefore
        if (before == null) {
            req.retriesBefore = now
        } else if (!SecurityKeyFailures.tryAgainAfterDrop(before, now)) {
            throw SecurityKeyFailures.wrongPin(now)
        }
    }

    @RequiresApi(Build.VERSION_CODES.O)
    private fun add(
        ctap: Ctap2Client,
        req: Request,
        rpId: String,
        userName: String,
        userId: ByteArray,
        salt: ByteArray,
        exclude: List<ByteArray>,
    ): JSObject {
        val pin = when {
            !ctap.isPinConfigured -> {
                val chosen = req.newPin ?: throw SecurityKeyFailures.pinNotSet()
                ctap.setPin(chosen)
                req.pinSet = true
                chosen
            }
            req.pinSet -> req.newPin
            // A new PIN was chosen for a key that has one: someone set it meanwhile. Ask for it.
            else -> req.pin
        } ?: throw SecurityKeyFailures.pinRequired()

        val id = req.made ?: run {
            val options = SecurityKeyRequest.createOptions(rpId, userName, userId, salt, exclude, random(32))
            val made = ctap.makeCredential(
                clientData("webauthn.create", rpId),
                PublicKeyCredentialCreationOptions.fromMap(options, SerializationType.JSON),
                rpId, pin, null, req.commandState(),
            )
            if (SecurityKeyRequest.prfEnabled(extensions(made)) == false) {
                return JSObject()
                    .put("rawIdB64", b64(made.rawId))
                    .put("prfEnabled", false)
                    .put("prfFirstB64", JSONObject.NULL)
                    .put("uv", false)
            }
            req.made = made.rawId
            // An NFC tap is one touch, and the add spent it: the secret is read on the next tap.
            if (!req.overUsb) throw NextTap()
            made.rawId
        }

        // The secret, read in the same session: over NFC within the same hold, over USB a second touch.
        req.touch = "touch-again"
        val (_, first, verified) = assertion(ctap, req, rpId, listOf(id to salt), salt, "required", pin)
        return JSObject()
            .put("rawIdB64", b64(id))
            .put("prfEnabled", true)
            .put("prfFirstB64", first?.let(::b64) ?: JSONObject.NULL)
            .put("uv", verified)
    }

    @RequiresApi(Build.VERSION_CODES.O)
    private fun read(
        ctap: Ctap2Client,
        req: Request,
        rpId: String,
        allow: List<Pair<ByteArray, ByteArray>>,
        salt: ByteArray,
        uv: String,
    ): JSObject {
        if (ctap.isPinConfigured && req.pin == null && uv == "required") throw SecurityKeyFailures.pinRequired()
        val (credential, first, verified) = assertion(ctap, req, rpId, allow, salt, uv, req.pin)
        return JSObject()
            .put("rawIdB64", b64(credential))
            .put("prfFirstB64", first?.let(::b64) ?: JSONObject.NULL)
            .put("uv", verified)
    }

    @RequiresApi(Build.VERSION_CODES.O)
    private fun assertion(
        ctap: Ctap2Client,
        req: Request,
        rpId: String,
        allow: List<Pair<ByteArray, ByteArray>>,
        salt: ByteArray,
        uv: String,
        pin: CharArray?,
    ): Triple<ByteArray, ByteArray?, Boolean> {
        val options = SecurityKeyRequest.readOptions(rpId, allow, salt, uv, random(32))
        val got = ctap.getAssertion(
            clientData("webauthn.get", rpId),
            PublicKeyCredentialRequestOptions.fromMap(options, SerializationType.JSON),
            rpId, pin, req.commandState(),
        )
        val data = (got.response as AuthenticatorAssertionResponse).authenticatorData
        return Triple(got.rawId, SecurityKeyRequest.prfFirst(extensions(got)), SecurityKeyRequest.userVerified(data))
    }

    /** Answers the call once, then lets the key go: discovery stops, the PINs are wiped. */
    private fun finish(req: Request, outcome: Any) {
        synchronized(req) {
            if (req.finished) return
            req.finished = true
        }
        synchronized(this) { if (open === req) open = null }
        req.state.cancel()
        req.pin?.fill('\u0000')
        req.newPin?.fill('\u0000')
        main.post {
            main.removeCallbacks(req.timeout)
            kit.stopUsbDiscovery()
        }
        // Reader mode stays on until the key leaves the phone: ended while it is still there, Android
        // hands the tag to its own NFC screen.
        val tag = req.tag
        val stopNfc = { main.post { if (open == null) kit.stopNfcDiscovery(activity) } }
        if (tag == null) stopNfc() else tag.remove { stopNfc() }
        emit("done")
        when (outcome) {
            is JSObject -> req.call.resolve(outcome)
            is KeyFailure -> req.call.reject(
                outcome.message,
                outcome.code,
                null,
                outcome.attemptsLeft?.let { JSObject().put("attemptsLeft", it) },
            )
        }
    }

    private fun emit(state: String) = notifyListeners("status", JSObject().put("state", state))

    private fun extensions(credential: PublicKeyCredential): Map<String, *> =
        credential.clientExtensionResults?.toMap(SerializationType.JSON) ?: emptyMap<String, Any>()

    @RequiresApi(Build.VERSION_CODES.O)
    private fun clientData(type: String, rpId: String) =
        ClientDataProvider.fromClientDataJson(SecurityKeyRequest.clientDataJson(type, rpId, random(32)))

    /** An error's chain by class and CTAP code, for the log. Never carries the PIN. */
    private fun describe(e: Throwable) = generateSequence(e) { it.cause.takeIf { c -> c !== it } }.joinToString(" <- ") {
        val code = (it as? CtapException)?.let { c -> " 0x%02x".format(c.ctapError) } ?: ""
        "${it.javaClass.simpleName}$code"
    }

    private fun random(n: Int) = ByteArray(n).also { SecureRandom().nextBytes(it) }

    private fun bytes(b64: String?) = b64?.takeIf { it.isNotEmpty() }?.let {
        try {
            Base64.decode(it, Base64.DEFAULT)
        } catch (e: IllegalArgumentException) {
            null
        }
    }

    private fun b64(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.NO_WRAP)

    private fun strings(array: JSArray?): List<String> = array?.toList<Any>()?.mapNotNull { it as? String } ?: emptyList()

    /** The key was added over NFC; its secret waits for the next tap. */
    private class NextTap : Exception()

    /** Any vendor's key, not only Yubico's (yubikit's default), but only HID devices: Android asks
     * the user about each device this lets through. */
    private object FidoUsbFilter : DeviceFilter() {
        override fun checkVendorProductIds(vendorId: Int, productId: Int) = true

        override fun checkUsbDevice(manager: UsbManager, device: UsbDevice) = hasHidInterface(device)
    }

    companion object {
        private const val TAG = "SecurityKey"

        /** As long as the desktop and browsers wait for a key. */
        private const val TIMEOUT_MS = 120_000L

        /** How long one NFC command may wait for the key's answer. Key operations take well under a
         * second; a tap that half-slipped then counts as a drop instead of hanging. */
        private const val NFC_COMMAND_TIMEOUT_MS = 5_000

        fun hasHidInterface(device: UsbDevice) =
            (0 until device.interfaceCount).any { device.getInterface(it).interfaceClass == UsbConstants.USB_CLASS_HID }
    }
}
