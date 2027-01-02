# Mobile update notice

The desktop app updates itself (`shell.updates`, see [desktop-port.md](desktop-port.md)). The mobile
apps cannot, so they only say a newer version exists and point at it. Code:
`packages/core/src/app/app-update.ts`, `app/hooks/useAppUpdate.ts`, `app/components/UpdateCard.tsx`.

## What it does

- When the vault list appears and the last answered check is a day old, the app fetches
  `https://bramble.sh/ios/latest.json` (a Pages Function that asks Apple, see `website/README.md`)
  or, on Android, `updates/android/latest.json` from `main` on raw.githubusercontent.com, which the
  release commits once the APK is public (updates/README.md). The request has no cookies and carries
  nothing from the vault or device.
- The saved time of that check is the only timer: both systems suspend the app in the background, and
  it can stay in memory for weeks without a fresh start. Coming to the foreground is not a trigger. A
  failed check waits an hour, so being offline does not cost a request on every visit to the list.
- If that version is newer than the installed one, the vault list shows a card, ahead of the
  What's new, review and default-manager cards, since an update may carry a security fix. One card
  shows at a time, and none for the rest of an open once one is closed (docs/whats-new.md).
- **iOS:** "Update now" opens the App Store listing. The URL is a constant in the app, not read from
  the manifest. The iOS endpoint reports what Apple says is live, so a build still in review or
  TestFlight never triggers the card, and a TestFlight build ahead of the store reads as current.
- **Android:** "Update now" opens the signed APK from the GitHub release in the browser, which
  downloads it; tapping the download installs it over the current app. Android refuses an APK whose
  signing certificate differs from the installed one, so a substituted file cannot replace Bramble.
  That check covers only an APK with Bramble's own package name: any other installs as a separate app.
  So the app also accepts only `releases/download/<tag>/<file>.apk` in this repo, compared after the
  address is parsed, and checks it again when the saved result is read back. It doesn't download the
  file itself, so it can't check the manifest's `sha256`.
- Closing the card records that version; the next newer one shows it again.
- Settings → About → Updates has "Check for updates when Bramble opens". It is on by default, like
  the desktop's, because a fix that reaches nobody fixes nothing. Off means no request at all and no
  card.
- **Installs another app keeps current** (F-Droid and its clients, Obtainium): Android names the
  app that installed Bramble (`PackageManager.getInstallSourceInfo`, `InstallSourcePlugin.kt`), and
  when it is one of those the app makes no request and shows no card. Settings → About → Updates
  says the app store keeps Bramble up to date instead of offering the switch. Any other installer,
  the system's package installer after a browser download included, checks as above.

## Why not install in the app on Android

Downloading and installing in place needs `REQUEST_INSTALL_PACKAGES`, a permission that lets an app
install other apps. A password manager holding it is a worse trust story than one tap through the
browser, which already has the user's "install unknown apps" grant from the first install.

## Not handled yet

- The check runs when the vault list mounts, so a locked app never checks.
