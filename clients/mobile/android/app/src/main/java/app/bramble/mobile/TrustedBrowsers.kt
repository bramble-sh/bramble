package app.bramble.mobile

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.annotation.RequiresApi
import java.security.MessageDigest
import java.util.Base64

// A curated allow-list of browsers we trust to vouch for a web page's origin. An autofill
// request's `webDomain` is attacker-controllable (any app can set it on a virtual view
// structure), so we honour it ONLY when the caller is a known browser: its package is listed
// here AND its actual signing certificate matches an allow-listed SHA-256 fingerprint. The
// certificate is OS-verified, so a malicious app cannot impersonate a browser.
//
// Source of the package + fingerprint values: Google's GPM privileged-apps list
//   https://www.gstatic.com/gpm-passkeys-privileged-apps/apps.json
// This is a maintained subset; keep it in sync (ideally by bundling the full file). A WRONG or
// MISSING fingerprint fails closed: that browser is treated as untrusted and its web autofill
// stops working, so confirm every entry on-device before shipping. The passkey provider reuses
// the same data via allowlistJson() for CallingAppInfo.getOrigin().
object TrustedBrowsers {

    // packageName -> allowed signing-cert SHA-256 fingerprints (uppercase, colon-separated hex,
    // matching the getPackageInfo signing-cert digest format).
    val BROWSERS: Map<String, Set<String>> = mapOf(
        "com.android.chrome" to
            setOf(
                "F0:FD:6C:5B:41:0F:25:CB:25:C3:B5:33:46:C8:97:2F:AE:30:F8:EE:74:11:DF:91:04:80:AD:6B:2D:60:DB:83",
                "19:75:B2:F1:71:77:BC:89:A5:DF:F3:1F:9E:64:A6:CA:E2:81:A5:3D:C1:D1:D5:9B:1D:14:7F:E1:C8:2A:FA:00",
            ),
        "org.mozilla.firefox" to
            setOf("A7:8B:62:A5:16:5B:44:94:B2:FE:AD:9E:76:A2:80:D2:2D:93:7F:EE:62:51:AE:CE:59:94:46:B2:EA:31:9B:04"),
        // Firefox Beta (#316): Mozilla signs it with the release key.
        "org.mozilla.firefox_beta" to
            setOf("A7:8B:62:A5:16:5B:44:94:B2:FE:AD:9E:76:A2:80:D2:2D:93:7F:EE:62:51:AE:CE:59:94:46:B2:EA:31:9B:04"),
        // Firefox Nightly (#433) has its own key, in GPM.
        "org.mozilla.fenix" to
            setOf("50:04:77:90:88:E7:F9:88:D5:BC:5C:C5:F8:79:8F:EB:F4:F8:CD:08:4A:1B:2A:46:EF:D4:C8:EE:4A:EA:F2:11"),
        "com.microsoft.emmx" to
            setOf("01:E1:99:97:10:A8:2C:27:49:B4:D5:0C:44:5D:C8:5D:67:0B:61:36:08:9D:0A:76:6A:73:82:7C:82:A1:EA:C9"),
        // Edge's Beta, Dev and Canary channels: GPM lists them under the stable release key.
        "com.microsoft.emmx.beta" to
            setOf("01:E1:99:97:10:A8:2C:27:49:B4:D5:0C:44:5D:C8:5D:67:0B:61:36:08:9D:0A:76:6A:73:82:7C:82:A1:EA:C9"),
        "com.microsoft.emmx.dev" to
            setOf("01:E1:99:97:10:A8:2C:27:49:B4:D5:0C:44:5D:C8:5D:67:0B:61:36:08:9D:0A:76:6A:73:82:7C:82:A1:EA:C9"),
        "com.microsoft.emmx.canary" to
            setOf("01:E1:99:97:10:A8:2C:27:49:B4:D5:0C:44:5D:C8:5D:67:0B:61:36:08:9D:0A:76:6A:73:82:7C:82:A1:EA:C9"),
        "com.brave.browser" to
            setOf("9C:2D:B7:05:13:51:5F:DB:FB:BC:58:5B:3E:DF:3D:71:23:D4:DC:67:C9:4F:FD:30:63:61:C1:D7:9B:BF:18:AC"),
        "com.duckduckgo.mobile.android" to
            setOf("BB:7B:B3:1C:57:3C:46:A1:DA:7F:C5:C5:28:A6:AC:F4:32:10:84:56:FE:EC:50:81:0C:7F:33:69:4E:B3:D2:D4"),
        "com.opera.mini.native" to
            setOf("57:AC:BC:52:5F:1B:2E:BD:19:19:6C:D6:F0:14:39:7C:C9:10:FD:18:84:1E:0A:E8:50:FE:BC:3E:1E:59:3F:F2"),
        // Samsung Internet (#70). GPM marks its second key userdebug, which getOrigin ignores on user
        // builds, so only the release key is here.
        "com.sec.android.app.sbrowser" to
            setOf("34:DF:0E:7A:9F:1C:F1:89:2E:45:C0:56:B4:97:3C:D8:1C:CF:14:8A:40:50:D1:1A:EA:4A:C5:A6:5F:90:0A:42"),
        "com.sec.android.app.sbrowser.beta" to
            setOf("34:DF:0E:7A:9F:1C:F1:89:2E:45:C0:56:B4:97:3C:D8:1C:CF:14:8A:40:50:D1:1A:EA:4A:C5:A6:5F:90:0A:42"),
        // Vivaldi self-signs its three channels with one key. Added while diagnosing #42, but not a
        // fix for it: the reported failure is the get-flow entry, not origin trust.
        "com.vivaldi.browser" to
            setOf("E8:A7:85:44:65:5B:A8:C0:98:17:F7:32:76:8F:56:89:B1:66:2E:C4:B2:BC:5A:0B:C0:EC:13:8D:33:CA:3D:1E"),
        "com.vivaldi.browser.snapshot" to
            setOf("E8:A7:85:44:65:5B:A8:C0:98:17:F7:32:76:8F:56:89:B1:66:2E:C4:B2:BC:5A:0B:C0:EC:13:8D:33:CA:3D:1E"),
        "com.vivaldi.browser.sopranos" to
            setOf("E8:A7:85:44:65:5B:A8:C0:98:17:F7:32:76:8F:56:89:B1:66:2E:C4:B2:BC:5A:0B:C0:EC:13:8D:33:CA:3D:1E"),
        // Waterfox (#202): GPM's key, plus the key its GitHub APKs are signed with (read from the
        // 1.2.11 release APK), since the two differ.
        "net.waterfox.android.release" to
            setOf(
                "29:39:99:7A:2D:8F:07:30:3C:EB:37:AD:68:10:AF:EF:0B:DA:71:0B:E2:11:64:76:E3:52:5A:73:79:EC:2E:1A",
                "F0:91:CA:39:98:B4:9E:15:9D:23:EE:95:58:69:99:C7:5D:0B:70:23:FC:F9:C5:41:92:A8:13:00:AC:16:6E:17",
            ),
        // Titanium (#430), once called Helium: GPM's key, the same as on its GitHub APKs.
        "io.github.jqssun.helium" to
            setOf("09:55:40:49:4D:53:F4:8C:A0:51:BC:86:C3:92:C4:6E:DB:29:72:5D:A5:59:2B:D8:AF:3C:3D:02:7B:31:66:BB"),
        // The other browsers in GPM that people can install, release keys only. Left out: debug and
        // internal builds, discontinued browsers, apps that aren't browsers, and com.android.browser,
        // which names no vendor.
        // Chrome's, Brave's and Opera's other channels.
        "com.chrome.beta" to
            setOf(
                "DA:63:3D:34:B6:9E:63:AE:21:03:B4:9D:53:CE:05:2F:C5:F7:F3:C5:3A:AB:94:FD:C2:A2:08:BD:FD:14:24:9C",
                "3D:7A:12:23:01:9A:A3:9D:9E:A0:E3:43:6A:B7:C0:89:6B:FB:4F:B6:79:F4:DE:5F:E7:C2:3F:32:6C:8F:99:4A",
            ),
        "com.chrome.dev" to
            setOf(
                "90:44:EE:5F:EE:4B:BC:5E:21:DD:44:66:54:31:C4:EB:1F:1F:71:A3:27:16:A0:BC:92:7B:CB:B3:92:33:CA:BF",
                "3D:7A:12:23:01:9A:A3:9D:9E:A0:E3:43:6A:B7:C0:89:6B:FB:4F:B6:79:F4:DE:5F:E7:C2:3F:32:6C:8F:99:4A",
            ),
        "com.chrome.canary" to
            setOf("20:19:DF:A1:FB:23:EF:BF:70:C5:BC:D1:44:3C:5B:EA:B0:4F:3F:2F:F4:36:6E:9A:C1:E3:45:76:39:A2:4C:FC"),
        "com.brave.browser_beta" to
            setOf("9C:2D:B7:05:13:51:5F:DB:FB:BC:58:5B:3E:DF:3D:71:23:D4:DC:67:C9:4F:FD:30:63:61:C1:D7:9B:BF:18:AC"),
        "com.brave.browser_nightly" to
            setOf("9C:2D:B7:05:13:51:5F:DB:FB:BC:58:5B:3E:DF:3D:71:23:D4:DC:67:C9:4F:FD:30:63:61:C1:D7:9B:BF:18:AC"),
        "com.opera.browser" to
            setOf("5D:6A:FB:F8:7F:65:2A:F0:46:47:AD:A0:DF:63:4C:F2:23:70:90:0B:16:4B:09:D5:0B:D2:3A:A2:CB:52:85:B8"),
        "com.opera.browser.beta" to
            setOf("5D:6A:FB:F8:7F:65:2A:F0:46:47:AD:A0:DF:63:4C:F2:23:70:90:0B:16:4B:09:D5:0B:D2:3A:A2:CB:52:85:B8"),
        "com.opera.mini.native.beta" to
            setOf("57:AC:BC:52:5F:1B:2E:BD:19:19:6C:D6:F0:14:39:7C:C9:10:FD:18:84:1E:0A:E8:50:FE:BC:3E:1E:59:3F:F2"),
        // Firefox Focus and Klar share one key.
        "org.mozilla.focus" to
            setOf("62:03:A4:73:BE:36:D6:4E:E3:7F:87:FA:50:0E:DB:C7:9E:AB:93:06:10:AB:9B:9F:A4:CA:7D:5C:1F:1B:4F:FC"),
        "org.mozilla.focus.beta" to
            setOf("62:03:A4:73:BE:36:D6:4E:E3:7F:87:FA:50:0E:DB:C7:9E:AB:93:06:10:AB:9B:9F:A4:CA:7D:5C:1F:1B:4F:FC"),
        "org.mozilla.focus.nightly" to
            setOf("62:03:A4:73:BE:36:D6:4E:E3:7F:87:FA:50:0E:DB:C7:9E:AB:93:06:10:AB:9B:9F:A4:CA:7D:5C:1F:1B:4F:FC"),
        "org.mozilla.klar" to
            setOf("62:03:A4:73:BE:36:D6:4E:E3:7F:87:FA:50:0E:DB:C7:9E:AB:93:06:10:AB:9B:9F:A4:CA:7D:5C:1F:1B:4F:FC"),
        // Amazon Silk, HeyTap, Aloha, Yandex, Whale, Seznam, Ulaa.
        "com.amazon.cloud9" to
            setOf(
                "2F:19:AD:EB:28:4E:B3:6F:7F:07:78:61:52:B9:A1:D1:4B:21:65:32:03:AD:0B:04:EB:BF:9C:73:AB:6D:76:25",
                "70:D5:68:EC:6A:E6:F3:38:BC:1A:63:99:A6:53:7E:E0:69:08:CA:1D:72:FB:8F:F0:48:74:AB:95:43:3B:25:0E",
            ),
        "com.heytap.browser" to
            setOf(
                "B2:9A:A0:BB:DC:9F:D9:DE:F5:5D:C5:6E:A7:D7:45:76:D5:84:6C:BC:F5:E5:AB:D3:05:E2:D9:31:9E:4F:42:AE",
                "AF:F8:A7:49:CF:0E:7D:75:44:65:D0:FB:FA:7B:8D:0C:64:5E:22:5C:10:C6:E2:32:AD:A0:D9:74:88:36:B8:E5",
                "A8:FE:A4:CA:FB:93:32:DA:26:B8:E6:81:08:17:C1:DA:90:A5:03:0E:35:A6:0A:79:E0:6C:90:97:AA:C6:A4:42",
            ),
        "com.aloha.browser" to
            setOf("12:36:88:A4:7F:71:83:91:65:FF:60:44:CD:3B:E2:16:8D:1F:A4:CD:28:3C:80:37:61:2C:0B:0A:20:46:77:01"),
        "com.alohamobile.browser" to
            setOf("12:36:88:A4:7F:71:83:91:65:FF:60:44:CD:3B:E2:16:8D:1F:A4:CD:28:3C:80:37:61:2C:0B:0A:20:46:77:01"),
        "com.yandex.browser" to
            setOf("AC:A4:05:DE:D8:B2:5C:B2:E8:C6:DA:69:42:5D:2B:43:07:D0:87:C1:27:6F:C0:6A:D5:94:27:31:CC:C5:1D:BA"),
        "com.yandex.browser.beta" to
            setOf("AC:A4:05:DE:D8:B2:5C:B2:E8:C6:DA:69:42:5D:2B:43:07:D0:87:C1:27:6F:C0:6A:D5:94:27:31:CC:C5:1D:BA"),
        "com.yandex.browser.alpha" to
            setOf("AC:A4:05:DE:D8:B2:5C:B2:E8:C6:DA:69:42:5D:2B:43:07:D0:87:C1:27:6F:C0:6A:D5:94:27:31:CC:C5:1D:BA"),
        "com.yandex.browser.corp" to
            setOf("AC:A4:05:DE:D8:B2:5C:B2:E8:C6:DA:69:42:5D:2B:43:07:D0:87:C1:27:6F:C0:6A:D5:94:27:31:CC:C5:1D:BA"),
        "com.naver.whale" to
            setOf("0B:8B:85:23:BB:4A:EF:FA:34:6E:4B:DD:4F:BF:7D:19:34:50:56:9A:A1:4A:AA:D4:AD:FD:94:A3:F7:B2:27:BB"),
        "cz.seznam.sbrowser" to
            setOf("DB:95:40:66:10:78:83:6E:4E:B1:66:F6:9E:F4:07:30:9E:8D:AE:33:34:68:5E:C8:F6:FA:2F:13:81:B9:AC:F6"),
        "com.zoho.primeum.stable" to
            setOf("A9:D6:D0:A2:AF:DB:15:84:9B:8C:D3:1D:51:FE:73:B8:E1:B1:70:BA:A5:70:C2:F8:F2:A3:F8:65:28:29:CB:BD"),
        // Comet, Norton Neo, Quetta, DDU, Bare, Puffin, Aerium, Zed, WS, Keep.
        "ai.perplexity.comet" to
            setOf("89:58:A4:05:40:1F:69:F5:B0:FB:54:44:24:74:6C:40:DE:C3:0C:09:1F:40:1F:95:1F:61:3C:48:35:C3:E5:EC"),
        "com.norton.neo" to
            setOf("C5:2A:34:DE:F8:1E:DE:D5:3D:48:AD:D3:75:6C:73:24:A8:5B:42:04:D5:65:A7:22:0F:08:38:E3:07:6D:03:4B"),
        "net.quetta.browser" to
            setOf("BE:FE:E7:31:12:6A:A5:6E:7E:FD:AE:AF:5E:F3:FA:EA:44:1C:19:CC:E0:CA:EC:42:6B:65:BB:F8:2C:59:46:80"),
        "com.ddu.browser.oversea" to
            setOf("C7:47:D6:7E:BA:B1:1A:94:E5:9A:DB:AA:1D:A6:33:D0:5D:79:A9:C4:1E:D7:F4:75:94:59:4D:BB:7F:AC:73:69"),
        "org.barebrowser" to
            setOf("AE:2A:0E:7F:B7:A1:32:EC:51:7D:26:A8:E7:C8:3D:27:5E:83:74:7B:0A:77:7D:4A:42:22:5B:1D:34:32:71:A0"),
        "com.cloudmosa.puffinSecureBrowser" to
            setOf("AA:FE:32:67:2A:42:C0:65:16:06:40:A0:90:DE:41:A5:98:8E:CC:DD:0D:BE:B2:5C:6D:D0:D3:01:A6:FD:27:F0"),
        "com.aeriumbrowser.android" to
            setOf(
                "BD:ED:28:12:DF:1D:31:54:C0:1A:E7:13:89:D4:52:D9:21:00:02:00:D4:66:C1:90:4D:9A:DF:A8:45:68:5D:D4",
                "FC:20:0D:57:1C:59:12:E3:8D:02:A2:CB:82:21:F3:2C:F4:79:34:20:2E:61:2D:CA:76:B5:1E:07:3C:FB:27:4B",
            ),
        "com.browser.red" to
            setOf("76:B4:5A:BA:51:25:47:28:A4:78:5B:30:FB:90:B1:FF:A9:02:F8:D1:AA:A9:DC:67:91:8E:33:D4:21:C0:D5:CF"),
        "com.wsapp.browser" to
            setOf("F5:21:95:30:FC:8F:87:99:3B:3C:F5:0E:83:8A:96:75:AB:3B:2D:C5:79:A2:A8:52:0D:99:87:2A:26:B1:5C:5F"),
        "com.keepbrowser" to
            setOf("45:EB:E2:61:74:53:F5:56:36:9E:EC:39:BD:38:64:AC:C0:7A:0B:A7:39:5A:21:16:1F:02:1E:A8:A9:13:3D:F1"),
        // Work browsers: Island, Prisma (once Talon), Netskope.
        "io.island.Island" to
            setOf("D9:C3:39:AC:9C:3A:EE:E1:75:1D:85:8C:35:D9:BA:C5:CC:87:B3:CE:76:30:93:F0:F5:10:64:F5:A2:F6:9B:04"),
        "io.island.island.intune" to
            setOf("C2:38:24:15:41:20:A0:8F:C3:95:42:AC:D8:2A:E9:24:94:78:80:1E:47:FD:6C:66:2B:18:1C:28:CA:7E:59:4E"),
        "com.talonsec.talon" to
            setOf(
                "A3:66:03:44:A6:F6:AF:CA:81:8C:BF:43:96:A2:3C:CF:D5:ED:7A:78:1B:B4:A3:D1:85:03:01:E2:F4:6D:23:83",
                "E2:A5:64:74:EA:23:7B:06:67:B6:F5:2C:DC:E9:04:5E:24:88:3B:AE:D0:82:59:9A:A2:DF:0B:60:3A:CF:6A:3B",
            ),
        "com.talonsec.intune.talon" to
            setOf("09:0C:4C:E6:20:65:9B:04:00:35:8F:C8:3F:DC:9F:02:D2:AB:77:C3:7F:4C:80:14:30:8E:FF:96:BA:54:49:55"),
        "com.netskope.browser" to
            setOf("B8:BB:F5:9C:BD:84:EB:21:7B:F4:3D:1C:50:E8:5C:53:43:E7:93:69:03:93:90:06:9D:C0:0B:A8:A8:8F:BA:DE"),
        // Privacy browsers NOT in Google's GPM list, so permanent MANUAL entries. Fingerprints are read
        // on-device (never guessed), not from GPM. Vanadium (GrapheneOS Chromium, shipped as Trichrome)
        // is signed with the GrapheneOS release key; GPM has since listed it with this same key.
        // See docs/sec-audit-7726.md B2 / #9.
        "app.vanadium.browser" to
            setOf("C6:AD:B8:B8:3C:6D:4C:17:D2:92:AF:DE:56:FD:48:8A:51:D3:16:FF:8F:2C:11:C5:41:02:23:BF:F8:A7:DB:B3"),
        // IronFox (hardened Gecko, Mull successor; package changed from us.spotco.fennec_dos).
        "org.ironfoxoss.ironfox" to
            setOf("C5:E2:91:B5:A5:71:F9:C8:CD:9A:97:99:C2:C9:4E:02:EC:97:03:94:88:93:F2:CA:75:6D:67:B9:42:04:F9:04"),
        // Firefox from F-Droid (Fenix, "Fennec" flavour): a SEPARATE package with F-Droid's signing key,
        // so the GPM org.mozilla.firefox entry doesn't cover it. Common on GrapheneOS. Read on-device.
        "org.mozilla.fennec_fdroid" to
            setOf("06:66:53:58:EF:D8:BA:05:BE:23:6A:47:A1:2C:B0:95:8D:7D:75:DD:93:9D:77:C2:B3:1F:53:98:53:7E:BD:C5"),
        // More browsers absent from GPM, taken from a community-maintained privileged-browsers list
        // that agrees with the on-device keys above for IronFox and Fennec F-Droid. Not yet read
        // on-device. IronFox Nightly shares IronFox's key.
        "org.ironfoxoss.ironfox.nightly" to
            setOf("C5:E2:91:B5:A5:71:F9:C8:CD:9A:97:99:C2:C9:4E:02:EC:97:03:94:88:93:F2:CA:75:6D:67:B9:42:04:F9:04"),
        "org.cromite.cromite" to
            setOf("63:3F:A4:1D:82:11:D6:D0:91:6A:81:9B:89:66:8C:6D:E9:2E:64:23:2D:A6:7F:9D:16:FD:81:C3:B7:E9:23:FF"),
        "org.calyxos.chromium" to
            setOf("CB:33:EE:73:84:2F:2F:BD:C3:E3:52:5F:D1:C3:74:07:41:82:6F:33:84:9B:C9:6F:95:4D:76:18:17:D3:00:EB"),
        "com.iode.firefox" to
            setOf("C9:96:DA:AB:86:A8:CD:32:53:77:49:A5:EE:1D:C2:F9:84:F2:9D:43:F3:06:7D:2C:0A:54:BF:8B:BF:AB:62:C0"),
        "io.github.forkmaintainers.iceraven" to
            setOf("9C:0D:22:37:9F:48:7B:70:A4:F9:F8:BE:C0:17:3C:F9:1A:16:44:F0:8F:93:38:5B:5B:78:2C:E3:76:60:BA:81"),
        // WebLibre signs stable and alpha alike, with two keys.
        "eu.weblibre.gecko" to
            setOf(
                "BB:2A:97:F5:61:53:35:C9:E5:7C:86:6F:1C:30:ED:4F:D7:D7:BD:DC:BC:BC:06:68:FE:93:A5:79:17:3D:3D:2D",
                "8F:52:6E:1E:53:D6:BD:4D:FB:F4:F4:B9:3C:2A:91:EC:B5:CB:8D:A5:E1:4A:D9:4C:25:70:E1:E3:C7:13:52:7F",
            ),
        "eu.weblibre.gecko.alpha" to
            setOf(
                "BB:2A:97:F5:61:53:35:C9:E5:7C:86:6F:1C:30:ED:4F:D7:D7:BD:DC:BC:BC:06:68:FE:93:A5:79:17:3D:3D:2D",
                "8F:52:6E:1E:53:D6:BD:4D:FB:F4:F4:B9:3C:2A:91:EC:B5:CB:8D:A5:E1:4A:D9:4C:25:70:E1:E3:C7:13:52:7F",
            ),
    )

    // Privileged callers that are not browsers, trusted for a passkey request's origin only, never
    // for an autofill webDomain. Google Play Services relays the request when a passkey QR code on
    // another device is scanned (hybrid). Release keys from the GPM privileged-apps list.
    val PASSKEY_RELAYS: Map<String, Set<String>> = mapOf(
        "com.google.android.gms" to
            setOf(
                "7C:E8:3C:1B:71:F3:D5:72:FE:D0:4C:8D:40:C5:CB:10:FF:75:E6:D8:7D:9D:F6:FB:D5:3F:04:68:C2:90:50:53",
                "D2:2C:C5:00:29:9F:B2:28:73:A0:1A:01:0D:E1:C8:2F:BE:4D:06:11:19:B9:48:14:DD:30:1D:AB:50:CB:76:78",
                "F0:FD:6C:5B:41:0F:25:CB:25:C3:B5:33:46:C8:97:2F:AE:30:F8:EE:74:11:DF:91:04:80:AD:6B:2D:60:DB:83",
                "19:75:B2:F1:71:77:BC:89:A5:DF:F3:1F:9E:64:A6:CA:E2:81:A5:3D:C1:D1:D5:9B:1D:14:7F:E1:C8:2A:FA:00",
            ),
    )

    /** A browser of any kind (allow-listed, or a caller that can VIEW arbitrary web
     * pages, like ROLE_BROWSER's VIEW + BROWSABLE check): a package association would make
     * every page in such a caller match. Errs toward "browser", which only costs the prompt. */
    fun isBrowserApp(context: Context, packageName: String?): Boolean {
        val pkg = packageName ?: return false
        if (BROWSERS.containsKey(pkg)) return true
        return try {
            listOf("http", "https").any { scheme ->
                val probe = Intent(Intent.ACTION_VIEW, Uri.parse("$scheme://bramble.invalid/"))
                    .addCategory(Intent.CATEGORY_BROWSABLE)
                // MATCH_ALL: without it a web-intent query keeps only the default browser.
                context.packageManager.queryIntentActivities(probe, PackageManager.MATCH_ALL)
                    .any { it.activityInfo?.packageName == pkg }
            }
        } catch (e: Exception) {
            false
        }
    }

    /** True iff `packageName` is an allow-listed browser AND its real signing cert matches. */
    fun isTrustedBrowser(context: Context, packageName: String?): Boolean {
        val pkg = packageName ?: return false
        val allowed = BROWSERS[pkg] ?: return false
        return signingFingerprints(context.packageManager, pkg).any { it in allowed }
    }

    /** The allow-list as the JSON string `CallingAppInfo.getOrigin()` expects (Google's GPM
     * privileged-apps format), built from BROWSERS and PASSKEY_RELAYS. The package names and
     * fingerprints contain no JSON-special characters, so plain concatenation is safe. Used by the
     * passkey provider to decide whether to trust a caller-supplied origin. */
    fun allowlistJson(): String {
        val apps =
            (BROWSERS + PASSKEY_RELAYS).entries.joinToString(",") { (pkg, fingerprints) ->
                val signatures =
                    fingerprints.joinToString(",") {
                        """{"build":"release","cert_fingerprint_sha256":"$it"}"""
                    }
                """{"type":"android","info":{"package_name":"$pkg","signatures":[$signatures]}}"""
            }
        return """{"apps":[$apps]}"""
    }

    /** SHA-256 of a signing certificate's DER bytes, formatted like the allow-list (uppercase,
     * colon-separated). Exposed for unit tests. */
    internal fun certFingerprint(der: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(der)
        return digest.joinToString(":") { "%02X".format(it) }
    }

    /** The hash `android://<hash>@<package>` pins carry (Google Password Manager /
     * Chrome app ids): base64url, padded, of the signing certificate's SHA-512, per
     * Chromium's affiliation_utils.h. java.util.Base64 is API 26, as is every caller. */
    @RequiresApi(Build.VERSION_CODES.O)
    internal fun facetCertHash(der: ByteArray): String =
        Base64.getUrlEncoder().encodeToString(MessageDigest.getInstance("SHA-512").digest(der))

    /** DER bytes of a package's current signing certificates, with the ones it changed from if
     * `withPast`; empty if absent or unreadable. */
    private fun signingCerts(pm: PackageManager, pkg: String, withPast: Boolean = false): List<ByteArray> =
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val info = pm.getPackageInfo(pkg, PackageManager.GET_SIGNING_CERTIFICATES)
                val signing = info.signingInfo
                // The history is null for an app with several signers, which can't change them.
                val certs = if (withPast) signing?.signingCertificateHistory else null
                (certs ?: signing?.apkContentsSigners ?: emptyArray()).map { it.toByteArray() }
            } else {
                @Suppress("DEPRECATION")
                val info = pm.getPackageInfo(pkg, PackageManager.GET_SIGNATURES)
                @Suppress("DEPRECATION")
                (info.signatures ?: emptyArray()).map { it.toByteArray() }
            }
        } catch (e: Exception) {
            emptyList()
        }

    /** The SHA-256 fingerprints of a package's current signing certificates (uppercase,
     * colon-separated). Empty if the package is absent or unreadable. Shared with the Digital
     * Asset Links check. */
    internal fun signingFingerprints(pm: PackageManager, pkg: String): Set<String> =
        signingCerts(pm, pkg).map { certFingerprint(it) }.toSet()

    /** facetCertHash of every certificate a package proves is its own: the current one and, after a
     * key change, the ones before it, oldest first. The first is the same on every phone, though
     * Android 12 and older keep the app under its first key. */
    @RequiresApi(Build.VERSION_CODES.O)
    internal fun signingCertHashes(pm: PackageManager, pkg: String): Set<String> =
        signingCerts(pm, pkg, withPast = true).map { facetCertHash(it) }.toSet()
}
