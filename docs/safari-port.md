# Safari extension: spike findings

Should Bramble ship a Safari extension, and what would it take? This spike answers that for
issue #172. Platform facts are dated **2026-12** (Safari 27.2, Xcode 27.3, macOS 27.2). Check
them again before building.

## Summary

- **It is feasible, and most of the work is packaging, not the extension.** The extension
  already builds for Safari from the same source. A new `TARGET=safari` build (Firefox's
  background page and MAIN-world passkey scripts, with Safari's manifest) goes through Apple's
  converter, and the result compiles for macOS and the iOS Simulator. At run time Safari has
  `chrome.offscreen`, so the crypto host runs in an offscreen document as on Chrome.
- **What it adds over macOS AutoFill:** the in-page dropdown and field detection, save and
  update prompts, 2FA code fill, the passkey corner card, and our own match order (#183).
  Those are the gaps reporters listed on #172. AutoFill stays as it is for people who prefer
  Safari's own UI.
- **Distribution: its own app on the Mac App Store first, the desktop app later.** Safari only
  takes an extension inside a Mac app, but that app can be a small one of its own: "Bramble for
  Safari", independent of the desktop app, as the Chrome and Firefox extensions are. The App
  Store updates it, and Safari's Settings > Extensions > "More Extensions" leads there. The cost
  is App Store review on every release and no mailbox purchase link in it, as on iOS. A
  Developer ID download from the website would skip review but leave the extension without
  updates. The desktop app comes later; see "Later: the desktop app". **iOS later, or never:**
  the iOS app's AutoFill already covers Safari there, iOS has no `windows.create`, and the App
  Store rules apply.
- **The one big new piece is the desktop link.** Safari's native messaging only reaches the
  extension's own containing app, through a short-lived app extension. It can't spawn the proxy
  binary Chrome and Firefox use. The extension works without the link (its own vault, P2P sync),
  so the link can come in a second step.
- **It runs in Safari 27.2 (2026-12-22).** Creating a vault, saving a login, filling it,
  registering and using a passkey on webauthn.io, and sync all worked. The live run found a
  WebKit passkey bug (now fixed for every WebKit browser), the wrong browser name, and Safari
  painting the toolbar icon in the accent colour: see "Live run".

## What the spike built

- `packages/manifests/safari/manifest.json`: the Firefox manifest without
  `browser_specific_settings`, `idle`, `identity` and the optional `privacy`, and with PNG
  action icons in place of Firefox's themed SVG.
- `TARGET=safari` in `clients/extension/vite.config.ts`, writing `dist-safari`. Like Firefox it
  builds the MAIN-world passkey scripts (`webauthn-inpage.js`, `webauthn-bridge.js`).
  `pnpm build:safari` and `pnpm dev:safari` in `clients/extension`.

### Wrapping and building it

```sh
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
cd clients/extension && pnpm build:safari
xcrun safari-web-extension-converter dist-safari \
  --project-location /tmp/safari-spike-xcode --app-name "Bramble Safari Spike" \
  --bundle-identifier app.bramble.safarispike --swift --copy-resources \
  --no-open --no-prompt --force
cd "/tmp/safari-spike-xcode/Bramble Safari Spike"
xcodebuild -scheme "Bramble Safari Spike (macOS)" -configuration Debug \
  -derivedDataPath /tmp/safari-spike-dd \
  CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= build
xcodebuild -scheme "Bramble Safari Spike (iOS)" -configuration Debug \
  -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath /tmp/safari-spike-dd-ios CODE_SIGNING_ALLOWED=NO build
```

Both builds succeed (macOS app: 10 MB, ad-hoc signed, appex sandboxed). The spike's bundle id
is its own, so it can't take over the desktop app's AutoFill or links. The converter warns that
`background.type` and `content_scripts.world` are unsupported. Its list is stale: both work in
Safari 27.2.

### Trying it in Safari (needs the user)

1. Safari > Settings > Advanced: turn on "Show features for web developers".
2. Develop > Developer Settings: turn on "Allow unsigned extensions" (asks for the login
   password, and turns off again each time Safari quits).
3. Open `/tmp/safari-spike-dd/Build/Products/Debug/Bramble Safari Spike.app` once, so Safari
   sees the extension.
4. Safari > Settings > Extensions: turn on "Bramble Safari Spike", then Edit Websites > "Allow"
   on every website.
5. Create a vault in the popup and try a login page, webauthn.io and pairing with a phone.

With Develop > Developer Settings > "Allow JavaScript from Apple Events" on, AppleScript's
`do JavaScript` runs in the page world of a tab (find the tab by URL, not "current tab": the
front window may be another one), as for Orion.

## Live run (2026-12-22, Safari 27.2, macOS 27.2)

On a local login page, driven through AppleScript:

- **The background page loads.** A page-world `isUvpaa` request through the bridge got the
  background's own answer, not the bridge's `passthrough` fallback. So the module background
  and the router work.
- **The content script runs.** Both fields got their marks.
- **The MAIN-world script runs in the page's world,** but its `navigator.credentials.create/get`
  overrides were gone on 5 loads of 6, while its `PublicKeyCredential` overrides always stayed.
  A build that kept a reference to `navigator.credentials` from `window` kept them 6 of 6. So
  WebKit drops the `navigator.credentials` wrapper once no script holds it, and the next read
  gets a fresh object without our properties. The override now goes on
  `CredentialsContainer.prototype`: 6 of 6, and still there 20 s later. Orion runs the Firefox
  build on WebKit, so it likely had the same bug (not checked there).

Then by hand, by the user:

- **Popup and vault:** a new vault was created in the toolbar popup, so the WASM crypto host
  works in Safari's background page.
- **Save:** typing a login and submitting the form brought up the save card, and Save stored it.
  The fields then carried marks for it.
- **Fill:** picking the login from the in-page menu filled it.
- **Passkeys on webauthn.io:** register and authenticate both worked through Bramble's card,
  once the passkey provider setting was on. It's off by default (as everywhere): with it off,
  the request went to macOS, which offered the desktop app's AutoFill provider instead. Setup
  on a Mac with the desktop app should say which of the two will answer.

- **Sync:** pairing with another of the user's devices worked and showed "Synced now". The
  device first called itself "Orion on Mac": Safari has Orion's vendor and no `getBrowserInfo`,
  so `extensionBrowserName` now names Safari by its `safari-web-extension:` scheme first.

- **Toolbar icon:** Safari 27 paints an action icon it counts as grey in the accent colour on
  every page the extension may read, so the plain black and white marks came out purple. It
  renders the icon at 19 pt (38 px on Retina) and counts it as colour when at least 3% of the
  pixels with alpha 25 or more have two channels over 24 apart; painting the whole mark one
  colour still counts as one colour. The Safari build now draws the mark at 16, 19, 32 and 38 px
  in black or white at 85%, with 30 levels of blue on 5% of its pixels
  (`scripts/safari-toolbar-icons.mjs`, after Safari-WebMIDI's `tools/make-icons.swift`).
  `background/theme.ts` sets them on Safari, and the manifest's `icon_variants` names them for
  before the offscreen document reports. Checked live: black in light mode, white in dark,
  swapping as the appearance changes.

- **Safari's AutoFill key:** with "User names and passwords" on, Safari draws its key (with a
  menu chevron) at the end of the focused field only. The mark used to leave room for it on every
  login field, as for Orion. Nothing shows the key to the page: `getComputedStyle` with
  `::-webkit-credentials-auto-fill-button` answers empty, as for a made-up pseudo-element, and
  hit tests and scroll widths are the same with and without it. Leaving room only in the focused
  field moved the mark from under a click on it. So on Safari the mark keeps the edge.

Not yet checked: whether sync ran over WebRTC or the relay, the page being suspended and woken,
and the fill shortcut.

## Safari's API surface against ours

From MDN's browser-compat-data (`webextensions/`, read 2026-12-22) and Apple's compatibility
notes. Versions are macOS Safari unless marked.

| What we use | Safari | What it means for us |
| --- | --- | --- |
| `offscreen` | Yes in 27.2 (not in MDN's data) | Same as Chrome: an offscreen document hosts the crypto and reports the colour scheme. Seen live: the toolbar icon, which only the offscreen document's reporter sets, swaps the moment the system appearance changes |
| `webAuthenticationProxy` | No | MAIN-world transport, as on Firefox |
| `content_scripts.world: "MAIN"` | 18 | Passkeys need Safari 18+ |
| `background.scripts` + `type: module` | 14 / 16.4 | Non-persistent background page with a DOM |
| `storage.session` | 16.4 | OK |
| `unlimitedStorage` | 16 | OK. `storage.local` is capped at 5 MB without it |
| `idle` | No | No lock on screen lock. Already optional in `background.ts`, but the setting still shows |
| `identity` | No | Cloud backup sign-in breaks. Apple says to run OAuth in a tab: `captureRedirectFromTab` already does that for loopback providers |
| `privacy` | No | Dropped from the manifest |
| `webRequest` | 18.4 (iOS 18.4) | Entry icons OK on current Safari |
| `action.openPopup` | 16 | OK |
| `windows.create` | macOS only | iOS has no pop-out or unlock window |
| `commands` | 14, shortcuts can't be changed | Fill shortcut OK |
| `runtime.connectNative` / `sendNativeMessage` | 14 | Only to the containing app's extension; see "Desktop link" |
| Content scripts | 14 | Don't run until the user allows the site in Safari's access popover |

## Work to ship (macOS)

Roughly in order. Sizes are a guess.

1. **A `safari` target** (built). `target.ts` names it by the `safari-web-extension:` scheme, and
   `packages/core/src/flags.ts` gives it its own values: `mailboxPurchase` off for the App Store,
   `lockOnScreenLock` off (no `idle`), security keys and Touch ID unlock off until tried there,
   and adding attachments off, as on Firefox, until Safari's sync is seen carrying file bytes.
2. **Setup steps** (small). Safari asks site by site unless the user picks "Always allow on
   every website". Setup should show that step, and the popup should say so when the page has no
   content script. Setup should also ask for Safari > Settings > AutoFill > "User names and
   passwords" off, as other password managers' Safari extensions do: Safari draws its AutoFill
   key in the focused field only with that on, and neither a page nor an extension can read the
   setting, so on Safari the mark keeps the field's edge and would sit over the key. That setting
   is also what the desktop app's macOS AutoFill needs in Safari, so in Safari people pick one:
   the extension, or the desktop app's AutoFill (which keeps working in other apps).
3. **Cloud backups** (built). The shell offers one-click sign-in only where
   `identity.launchWebAuthFlow` exists, so on Safari those providers hide and the backups that need
   no sign-in stay. Sending them through the tab capture instead is for later.
4. **The Mac App Store app** (built). `clients/safari/`, made once by
   `xcrun safari-web-extension-packager --macos-only` and committed, rather than made again on every
   build: `app.bramble.safari` carrying `app.bramble.safari.extension`, the desktop app's icon,
   macOS 15 and up (so Safari 18 and up, for the MAIN-world scripts), sandboxed, and no
   non-exempt encryption. The packager wrote Xcode 27's `project.xcproj`, which fastlane's project
   actions can't read, so the lanes pass signing and versions as build settings. It lists each
   top-level file of `dist-safari` by name, and the lane refuses to build when one is missing.
   The extension's version line starts at 1.0.0 in `packages/manifests/safari/manifest.json`.
5. **Release** (built, not yet run). `pnpm run release safari <bump>` and `safari-release.yml`,
   the iOS route under `fastlane mac`, always submitting for review; docs/release-signing.md,
   "Bramble for Safari". Owed before the first one: `fastlane mac certs` (it writes to the
   certificates repo), the App Store Connect answers and screenshots, and help articles for
   turning it on, allowing sites and turning Safari's password AutoFill off. The listing in
   `fastlane/metadata/safari` is English only.
6. **Desktop link** (large, can come second). Messages from the extension go to the appex
   (`sendNativeMessage`, or a `connectNative` port whose messages land in its `beginRequest`).
   The appex lives only as long as one request. It can forward each frame to the desktop app's
   local socket, as `BrambleAutoFill` already does for fills (`AppSession.swift`,
   `autofill_session.rs`, with the same code-signature check on both ends). With the extension in
   its own App Store app, that socket is in another app's container: both are the same team's,
   so a shared app group may reach it, but whether a Mac App Store app and a Developer ID app can
   share one is not yet checked. Replies come back on
   the request; anything the app starts on its own reaches the extension through
   `SFSafariApplication.dispatchMessage` on the `connectNative` port. Noise pairing stays as it
   is above that transport. Then `desktop-link.ts` gets a Safari transport beside
   `connectNative`.
7. **Testing** (ongoing). Playwright can't load Safari extensions. Unit tests cover the shared
   code. Live checks go through AppleScript `do JavaScript` in the page world, as for Orion,
   plus hand checks.

## Open questions

- Does the WASM crypto host survive Safari suspending the background page?
- Is `RTCPeerConnection` there in the background page?
- Does the MAIN-world `navigator.credentials` override get in before Safari's own passkey sheet,
  and does a passkey from the desktop app's AutoFill still work beside it?

## Later: the desktop app

Shipping the same extension inside `Bramble.app` too would make it one install for desktop
users. But Safari keys an extension to the app that carries it, so someone with both apps who
turns on both gets two Bramble extensions, each with its own vault and its own marks on every
field. Neither can see the other: Safari has no `management` API. So:

- **First choice:** no second copy. The desktop app offers "Get Bramble for Safari" (the App
  Store listing) and links to that extension (see "Desktop link").
- **If it is bundled anyway:** a second appex, `clients/desktop/macos/BrambleSafari/`, built and
  signed by `scripts/build-macos.ts` like BrambleAutoFill. The desktop app looks for the App
  Store app by bundle id and, when it's there, doesn't ask for its own copy to be turned on.
  Moving from one to the other keeps the logins only through sync: each copy's storage is its
  own.

## Why not iOS yet

The iOS app already fills in Safari through AutoFill. A Safari extension on iOS would keep a
second vault in Safari's storage unless it reads the app's through the App Group, which runs
into the single-writer reasons in passkey-provider.md. iOS also has no `windows.create`, so
unlock and passkey prompts need their own design, and it would ship under App Store rules
(`mailboxPurchase` off). It compiles, so it stays possible later.
