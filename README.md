# Bramble

[![Matrix](https://img.shields.io/badge/Matrix-%23general%3Abramble.sh-000000?logo=matrix&logoColor=white&style=flat-square)](https://matrix.to/#/%23general:bramble.sh)
[![Android version](https://img.shields.io/endpoint?url=https%3A%2F%2Fbramble.sh%2Fapi%2Fversion%2Fandroid)](https://bramble.sh/latest/android)
[![Android downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fbramble.sh%2Fapi%2Fdownloads%2Fandroid)](https://bramble.sh/latest/android)
[![Desktop version](https://img.shields.io/endpoint?url=https%3A%2F%2Fbramble.sh%2Fapi%2Fversion%2Fdesktop)](https://bramble.sh/latest/desktop)
[![macOS downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fbramble.sh%2Fapi%2Fdownloads%2Fmacos)](https://bramble.sh/latest/desktop)
[![Windows downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fbramble.sh%2Fapi%2Fdownloads%2Fwindows)](https://bramble.sh/latest/desktop)
[![Linux downloads](https://img.shields.io/endpoint?url=https%3A%2F%2Fbramble.sh%2Fapi%2Fdownloads%2Flinux)](https://bramble.sh/latest/desktop)
[![Support us on Ko-fi](https://img.shields.io/badge/Support%20us%20on%20Ko--fi-72A4F2?logo=kofi&logoColor=white)](https://ko-fi.com/bramble_sh)

Bramble is not your typical password manager: We don't store your data in the cloud - you own your data - but at the same time, it gives you all the conveniences of the cloud.

Bramble runs in:

- **Browser extension** for Firefox and Chromium browsers
- **Desktop app** for macOS, Windows and Linux
- **Mobile** for both iOS and Android

**Your devices sync with each other peer-to-peer, end-to-end encrypted.**

**Get Bramble:**

- Chromium: [Chrome Web Store](https://chromewebstore.google.com/detail/bramble/kmokhdhoggbdcgoepifeckhgbfakaknm)
- Firefox: [Firefox Add-ons Store](https://addons.mozilla.org/firefox/addon/bramble/)
- Desktop (macOS, Windows, Linux): [bramble.sh](https://bramble.sh)
- Android: [Releases](https://github.com/bramble-sh/bramble/releases)
- iOS: [App Store](https://apps.apple.com/us/app/bramble-password-manager/id6783071787)

[<img src="https://raw.githubusercontent.com/ImranR98/Obtainium/main/assets/graphics/badge_obtainium.png" alt="Get it on Obtainium" height="54">](https://apps.obtainium.imranr.dev/redirect?r=obtainium://add/https://github.com/bramble-sh/bramble)
[<img src="https://fdroid.gitlab.io/artwork/badge/get-it-on.png" alt="Get it on F-Droid" width="140">](https://f-droid.org/packages/app.bramble.mobile/)

Releases are signed with Bramble's release key, SHA-256

```
46:4F:5E:91:3C:22:D5:80:F5:8A:46:67:A3:AD:B2:B7:20:E6:FC:CE:05:F7:C0:60:5C:B4:56:02:FB:97:EC:E1
```

## Screenshots

| <img src="docs/screenshots/main.png" width="260" alt="Your vault"><br>**Your vault** | <img src="docs/screenshots/login-view.png" width="260" alt="A login and its 2FA code"><br>**A login and its 2FA code** | <img src="docs/screenshots/generator.png" width="260" alt="Password generator"><br>**Password generator** |
|:--:|:--:|:--:|
| <img src="docs/screenshots/autofill.png" width="260" alt="Autofill on a page"><br>**Autofill on a page** | <img src="docs/screenshots/email-alias.png" width="260" alt="An email alias at sign-up"><br>**An email alias at sign-up** | <img src="docs/screenshots/strong-password.png" width="260" alt="A strong password at sign-up"><br>**A strong password at sign-up** |
| <img src="docs/screenshots/fill-2fa.png" width="260" alt="Fill a 2FA code"><br>**Fill a 2FA code** | <img src="docs/screenshots/fill-card.png" width="260" alt="Fill a payment card"><br>**Fill a payment card** | <img src="docs/screenshots/login-new.png" width="260" alt="Save a new login"><br>**Save a new login** |
| <img src="docs/screenshots/login-update.png" width="260" alt="Update an existing login"><br>**Update an existing login** | <img src="docs/screenshots/passkey-save.png" width="260" alt="Add a passkey"><br>**Add a passkey** | <img src="docs/screenshots/passkey-use.png" width="260" alt="Sign in with a passkey"><br>**Sign in with a passkey** |
| <img src="docs/screenshots/multi-vault.png" width="260" alt="Pick a vault"><br>**Pick a vault** | <img src="docs/screenshots/settings-security.png" width="260" alt="Unlock methods"><br>**Unlock methods** | <img src="docs/screenshots/settings-sync.png" width="260" alt="Device sync"><br>**Device sync** |

## What it does

Your passwords and data are encrypted in your device and stay in your device. We don't host your vault in the cloud. We do, however, help keep your vault in sync between your devices. That is done in a private peer-to-peer fashion using WebRTC when possible, TURN when not. Devices find each other in a Nostr relay, where they meet and introduce. Nothing ever travels unencrypted (E2EE).

Crypto is all managed by the Rust core, which is compiled to wasm in the browser and native on iOS and Android.

## Backups

Your data being only stored in your devices can put you at risk for data loss, which is why Bramble has a first-party backups feature. This lets users run **scheduled automatic backups** to a target of your choice:

- S3 API compatible file storage
- WebDAV compatible file storage
- Google Drive (one click)
- Dropbox (one click)

You can also back up at any given time, or simply run an export.

## Mobile

The mobile apps share the same app and crypto core as other platforms, but have some additional native features built on top:

- System autofill. Enable it in your settings.
- Passkey authentication
- Unlock Bramble with your biometrics (FaceID, TouchID, etc.)

## Desktop

Bramble is on macOS, Linux and Windows, built with Tauri, again, leveraging the same app and crypto core. On top of all the base features, the desktop gives you:

- **Quick access.** Press Cmd/Ctrl+Shift+Space and a search bar appears, similar to macOS's Spotlight. Search for an item; autofill it in a connected browser; copy its password and TOTP; open it.
- **Backups run while the vault is locked.** For reliable backups that don't miss a schedule.
- **Browser linking.** Besides powering quick access, browser linking also serves as a tunnel between the two platforms, without ever reaching for the network.
- **SSH agent.** Bramble can serve as your SSH agent for secure ssh and git operations.


## Core features

- **Local-first.** Your vault is encrypted and stored on your own device, not on a server.[^1]
- **Public crypto.** Argon2id for your key, AES-256-GCM for the data, envelope encryption so every entry has its own key.
- **Everything is encrypted.** Site names, usernames, notes, all of it.
- **Smart and secure autofill.** `www.ikea.com`, `ca.accounts.ikea.com`, and `ikea.com` all match the same login. Clickjacking protections built-in.
- **Passkeys.** Bramble can serve as your passkey provider in all the browser, mobile and macOS (Windows coming soon)
- **Many entry types.** Logins, payment cards, secure notes, and SSH keys, each with their own fields (ID coming soon).
- **Encrypted backups.** Export your whole vault to an encrypted `.bramble`
- **Export to KeePass**. Save your vault as a standard `.kdbx` (KDBX4) with a password. No lock in.
- **Scheduled cloud backups.** Backup files are encrypted .bramble files. You can choose how many to keep at a time.
- **Password generator.** Strong passwords or passphrases, at a length of your choice.
- **Email aliases.** Keep your real email hidden. Bramble integrates with alias services like [Addy.io](https://addy.io), [SimpleLogin](https://simplelogin.io) [Fastmail](https://www.fastmail.com), [Firefox Relay](https://relay.firefox.com/) and [DuckDuckGo](https://duckduckgo.com/duckduckgo-help-pages/email-protection/duck-addresses), or from a custom domain configured to catch-all.
- **Many unlock options.** Master password, a hardware key (YubiKey, Touch ID, Windows Hello), biometrics on mobile, or an emergency code.
- **Emergency codes.** Every vault gets an emergency code at setup.
- **TOTP / 2FA codes.** Paste an `otpauth://` URI or bare secret and Bramble generates the six-digit codes.
- **Peer-to-peer sync.** Your vault syncs peer-to-peer over E2EE. Intelligent merging by field and overwrite protections baked in.
- **Password breach checking.** Opt-in [Have I Been Pwned check using k-anonymity](https://haveibeenpwned.com/Passwords).
- **Auto-lock.** Locks after configured idle time.
- **Import from the others.** Works with: 1Password (1Password 7 included), Bitwarden, Proton Pass, LastPass, Dashlane, NordPass, Enpass, AliasVault, RoboForm, mSecure, KeePass (KDBX4 key files included), Firefox, Apple Passwords, or Google Password Manager.
- **[Credential Exchange Protocol](https://bramble.sh/blog/credential-exchange).** Seamless data migration to (and from) Bramble.
- **Multiple vaults.** Separate your passwords for additional safety ([compartmentalization](https://en.wikipedia.org/wiki/Compartmentalization_(information_security))) or accommodation for a family setup.

## Versus cloud-based password managers

Who cares about your data more than you? No one. Bramble is here so **you can own your data and trust no 3rd party**. Cloud PMs keep getting breached everyday. Sometimes they tell us promptly, sometimes months later, sometimes they don't at all. E2EE is amazing, but your PII and metadata is still getting stolen in these breaches.

With Bramble:

- No central server to breach
- No PII[^2]
- You own your data
- You get a cloud-like experience without the risks
- Open source code, no security through obscurity

Tradeoffs:

- Device loss means you lose your passwords; Run automated backups.
- Forgetting your master password locks you out; Keep your emergency code safe.

[^1]: Two exceptions, with opt-in: the mailbox feature holds encrypted diffs, and deletes them once synced. Cloud backups keep an encrypted copy with a storage provider you pick. Neither can read your vault.

[^2]: There's no account, email or name. The paid mailbox account is just a number. Auto-renew keeps your card in Stripe, linked to that number.

## Encryption architecture

```mermaid
flowchart TD
    subgraph unlock["Unlock (any one of these)"]
        PW["Master password"]
        SK["Security key<br/>(WebAuthn PRF)"]
        RC["Emergency code"]
    end

    PW -->|"Argon2id"| KEK["Key-Encryption Key (KEK)<br/>32 bytes, never stored"]
    SK -->|"HKDF-SHA256"| KEK
    RC -->|"Argon2id"| KEK

    subgraph slots["Key slots (in the vault)"]
        S["wrapped Vault Key<br/>per slot"]
    end

    KEK -->|"AES-256-GCM unwrap"| VEK["Vault Key (VEK)<br/>random, protects everything"]
    S -.->|"one slot per unlock method"| VEK

    VEK -->|"decrypt entries blob"| ENTRIES["Encrypted entries"]
    VEK -->|"AES-256-GCM unwrap"| DEK["Per-entry key (DEK)<br/>fresh & random per save"]
    DEK -->|"AES-256-GCM decrypt"| DATA["Entry data<br/>(passwords, notes, cards, keys)"]
```

## AI usage disclosure

Code and security architecture were designed and scaffolded by hand by lead maintainer @flythenimbus.

Maintainers and contributors use LLMs to help write code, alongside code written by hand. Every change is reviewed and covered by the automated test suite, and every release is tested manually.

We don't list AI tools as co-authors. Whoever commits the code is responsible for it, and a maintainer reviews it by hand.

## Contributing

Open source and contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md), [GOVERNANCE.md](GOVERNANCE.md) and [code of conduct](CODE_OF_CONDUCT.md) before opening a PR.

See what's planned on the [roadmap](https://github.com/orgs/bramble-sh/projects/1/views/2).

**Found a security issue?** Please report via [GitHub Security Advisories](https://github.com/bramble-sh/bramble/security/advisories) or email; See [SECURITY.md](SECURITY.md) for details.

## Support

Bramble is free and open source. If it's useful to you, a tip is hugely appreciated. 💜

| Monero (XMR) | Bitcoin · Lightning | Bitcoin · on-chain |
|:---:|:---:|:---:|
| <img src="monero.png" alt="Monero donation QR code" width="200" /> | <img src="bitcoin-lightning.png" alt="Bitcoin Lightning donation QR code" width="200" /> | <img src="bitcoin-onchain.png" alt="Bitcoin on-chain donation QR code" width="200" /> |

**Monero (XMR)**

```
4AC3txuTwFm4fkamoYeK47c9EpnPwbreHNxJeKDYHiDNN6weD5vVA4BCH1azQhSxa6JjereuVpt21Pu2MyRDFDNNH6KGnWq
```

**Bitcoin · Lightning**

```
flythenimbus@cake.cash
```

**Bitcoin · on-chain**

```
bc1q78sd5rnuufqdtv9plp0p56hrq72c9unj8tec8t
```

## License

Copyright (C) 2026 Bramble

Bramble is free software, released under the GNU General Public License v3.0, with an additional permission that lets the apps ship through app stores (see [APP-STORE-EXCEPTION.md](APP-STORE-EXCEPTION.md)). See the [LICENSE](LICENSE) file for the full text. In short: use it, study it, fork it, and share it. If you distribute a modified version, pass the same freedoms along and make your source available under the GPLv3 too. The servers in `services/` are under the GNU Affero General Public License v3.0 instead (each has its own LICENSE file), so if you run a modified one for other people, offer them its source too.
