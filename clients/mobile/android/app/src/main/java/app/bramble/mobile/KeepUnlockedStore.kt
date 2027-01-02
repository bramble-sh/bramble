package app.bramble.mobile

import android.content.Context
import android.os.Build
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** A stored session: when it was last used, and its wrapped VEK. */
internal data class Slot(val at: Long, val iv: String, val ct: String)

// The Android equivalent of the iOS keep-unlocked Keychain sessions: a time-limited VEK
// cache per vault, so fills within the window skip re-auth. Each VEK is wrapped by a hardware-backed
// Keystore key that needs NO biometric (so the window is genuinely re-auth-free) but is
// gated on the device being unlocked, and stored in app-private prefs with a timestamp.
// The window is the vault's auto-lock timeout (auto-lock-minutes.ts): "Immediately" (-1) = auth
// every fill; N minutes; 0 = no timeout. None outlives a restart of the phone. The autofill service is
// short-lived per request, so the cache lives on disk, not in process memory. See docs/mobile-port.md.
object KeepUnlockedStore {
    private const val GCM_TAG_BITS = 128

    /** `vaultId`'s auto-lock timeout: its own, or the device's. */
    private fun autoLockMinutes(context: Context, vaultId: String?): Int {
        val prefs = BrambleAutofill.appPrefs(context, BrambleAutofill.CAPACITOR_PREFS)
        val device = BrambleAutofill.PREF_AUTOLOCK_MINUTES
        return autoLockMinutes(vaultId?.let { prefs.getString("$device:$it", null) }, prefs.getString(device, null))
    }

    /** From the two as stored, which is as JSON. */
    internal fun autoLockMinutes(own: String?, device: String?): Int =
        own?.trim()?.toIntOrNull() ?: device?.trim()?.toIntOrNull() ?: BrambleAutofill.DEFAULT_AUTOLOCK_MINUTES

    /** `vaultId` was unlocked on these screens: its session starts. Under "Immediately" it keeps none. */
    fun start(context: Context, vekB64: String, vaultId: String?) {
        if (autoLockMinutes(context, vaultId) >= 0) write(context, SESSION, vaultId, vekB64)
        endOthers(context, vaultId)
    }

    /** `vaultId` was used: its own window starts again, and no other vault's. This starts no session,
     * so one that ended while a screen had the vault open (locked in the app, or timed out) stays so. */
    fun slide(context: Context, vaultId: String?) {
        val minutes = autoLockMinutes(context, vaultId)
        val slot = SESSION + vaultId.orEmpty()
        val slid = prefs(context).getString(slot, null)
            ?.takeIf { minutes >= 0 }
            ?.let { slid(it, System.currentTimeMillis(), ttlMs(minutes)) }
        if (slid != null) prefs(context).edit().putString(slot, slid).apply()
        endOthers(context, vaultId)
    }

    /** `slot`, unless its window has elapsed or the phone has restarted since: a restart closes the app
     * too. A count of starts that isn't known (`boot`) counts as another. */
    internal fun live(slot: String, now: Long, ttlMs: Long?, boot: Int?): Slot? {
        val parts = slot.split("|")
        if (parts.size != 4 || boot == null || parts[1].toIntOrNull() != boot) return null
        val at = parts[0].toLongOrNull() ?: return null
        return if (elapsed(at, now, ttlMs)) null else Slot(at, parts[2], parts[3])
    }

    /** How many times the phone has started. */
    private fun bootCount(context: Context): Int? = try {
        Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT)
    } catch (e: Settings.SettingNotFoundException) {
        null
    }

    /** A slot as of `now`; null when its window has already elapsed. */
    internal fun slid(slot: String, now: Long, ttlMs: Long?): String? {
        val at = slot.substringBefore('|').toLongOrNull() ?: return null
        return if (elapsed(at, now, ttlMs)) null else "$now|${slot.substringAfter('|')}"
    }

    /** When several can't be open, the one unlocked or used ends every other vault's session. */
    private fun endOthers(context: Context, vaultId: String?) {
        if (BrambleAutofill.severalVaults(context)) return
        val edit = prefs(context).edit()
        prefs(context).all.keys.filter { it.startsWith(SESSION) && it != SESSION + vaultId.orEmpty() }.forEach { edit.remove(it) }
        edit.apply()
    }

    /** `vaultId` while its session is live; null when off, absent, or the window has elapsed. */
    fun load(context: Context, vaultId: String?): LiveVault? {
        val minutes = autoLockMinutes(context, vaultId)
        if (minutes < 0) { // off, or turned off since
            erase(context, SESSION + vaultId.orEmpty())
            return null
        }
        return read(context, SESSION, vaultId, ttlMs(minutes))
            ?.let { (vek, at) -> LiveVault(vaultId, vek, at) }
    }

    /** Null for no timeout. */
    private fun ttlMs(minutes: Int): Long? = if (minutes > 0) minutes * 60_000L else null

    private fun elapsed(at: Long, now: Long, ttlMs: Long?) = ttlMs != null && now - at > ttlMs

    /** Ends `vaultId`'s session, or with none every one, in every process: a cached VEK is unreadable
     * without its key. Leaves the prefs file alone (the app process's copy may be stale). Voids a
     * ceremony handoff too. */
    fun lock(vaultId: String? = null) {
        val keys = keyStore()
        if (vaultId != null) keys.deleteEntry(alias(vaultId))
        else keys.aliases().toList().filter { it.startsWith(BrambleAutofill.SESSION_KEY_ALIAS) }.forEach(keys::deleteEntry)
    }

    // --- one-shot credential-ceremony VEK handoff (MODE_GET unlock -> MODE_ASSERT sign) ---
    // The Credential Manager passkey GET is two activities: the first LISTS passkeys, the second
    // SIGNS with the picked one. A vault unlocked to be listed isn't asked for twice: the first hands
    // its VEK to the second through this short-lived, Keystore-wrapped slot - INDEPENDENT of the
    // keep-unlocked window, so it bridges even with "Immediately" auto-lock - cleared once the sign hop
    // consumes it, or another request starts. Same hardware key + unlocked-device gating as the sessions
    // above; just a tight fixed TTL. Only an unlock the user performed goes in here, never a session, so
    // it counts as the ceremony's user verification.
    private const val CEREMONY_TTL_MS = 120_000L

    fun saveCeremony(context: Context, vekB64: String, vaultId: String?) = write(context, CEREMONY, vaultId, vekB64)

    fun loadCeremony(context: Context, vaultId: String?): String? =
        read(context, CEREMONY, vaultId, CEREMONY_TTL_MS)?.first

    fun clearCeremonies(context: Context) {
        val prefs = prefs(context)
        val edit = prefs.edit()
        prefs.all.keys.filter { it.startsWith(CEREMONY) }.forEach { edit.remove(it) }
        edit.apply()
    }

    // --- slots, `<kind><vaultId>`: a wrapped VEK, when it was put there and in which start of the phone,
    // as "at|boot|iv|ciphertext" ---

    private const val SESSION = "session:"
    private const val CEREMONY = "ceremony:"

    private fun write(context: Context, kind: String, vaultId: String?, vekB64: String) {
        val slot = kind + vaultId.orEmpty()
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, loadKey(vaultId) ?: generateKey(vaultId))
            val ct = cipher.doFinal(vekB64.toByteArray(Charsets.UTF_8))
            val sealed = listOf(cipher.iv, ct).joinToString("|") { Base64.encodeToString(it, Base64.NO_WRAP) }
            val prefs = prefs(context)
            val edit = prefs.edit()
            // What a version with a single session left: nothing would end it.
            prefs.all.keys.filter { ':' !in it }.forEach { edit.remove(it) }
            edit.putString(slot, "${System.currentTimeMillis()}|${bootCount(context)}|$sealed").apply()
        } catch (e: Exception) {
            erase(context, slot)
        }
    }

    /** The slot's VEK and when it was put there; null, and gone, once no longer `live`. */
    private fun read(context: Context, kind: String, vaultId: String?, ttlMs: Long?): Pair<String, Long>? {
        val slot = kind + vaultId.orEmpty()
        val stored = prefs(context).getString(slot, null) ?: return null
        val (at, iv, ct) = live(stored, System.currentTimeMillis(), ttlMs, bootCount(context))
            ?: return null.also { erase(context, slot) }
        return try {
            val key = loadKey(vaultId) ?: return null
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, Base64.decode(iv, Base64.NO_WRAP)))
            String(cipher.doFinal(Base64.decode(ct, Base64.NO_WRAP)), Charsets.UTF_8) to at
        } catch (e: Exception) {
            erase(context, slot)
            null
        }
    }

    private fun erase(context: Context, slot: String) = prefs(context).edit().remove(slot).apply()

    private fun prefs(context: Context) =
        context.getSharedPreferences(BrambleAutofill.SESSION_PREFS, Context.MODE_PRIVATE)

    private fun alias(vaultId: String?) = "${BrambleAutofill.SESSION_KEY_ALIAS}:${vaultId.orEmpty()}"

    private fun keyStore() = KeyStore.getInstance(BrambleAutofill.BIOMETRIC_KEYSTORE).apply { load(null) }

    private fun loadKey(vaultId: String?): SecretKey? = keyStore().getKey(alias(vaultId), null) as? SecretKey

    private fun generateKey(vaultId: String?): SecretKey {
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, BrambleAutofill.BIOMETRIC_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            alias(vaultId),
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .apply {
                // Bind the cache to the device being unlocked, like the iOS item's
                // WhenUnlockedThisDeviceOnly. No biometric required: the window IS re-auth-free.
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) setUnlockedDeviceRequired(true)
            }
            .build()
        gen.init(spec)
        return gen.generateKey()
    }
}
