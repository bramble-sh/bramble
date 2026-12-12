---
version: 1.48.0
---

Bramble has a new look, and every Bramble app can now unlock with a security key.

- Bramble has a new look, with new colors, type and roomier screens. To keep the old one, choose Legacy under Colors in Settings → Appearance.
- The autofill menu and the save and passkey cards on web pages have the new look too.
- Unlock with a security key, like a YubiKey, in every Bramble app: the browser extensions, the desktop app, iPhone (iOS 26.4 or later) and Android.
- Add a computer by typing the 16-digit code shown under the QR code.
- Pairing and sync are protected against future quantum computers: ML-KEM-768 seals the full pairing code, and sync between devices on this version runs Noise KKpsk2 with a key from your vault's group key.
- Exporting your vault, sending items or adding a new way to unlock now asks for your master password first.
- The save card only offers to update a login for the same account, instead of listing every login on a busy site.
- Security fixes throughout, such as keeping the vault key away from the app's screens and clearing it from memory when you lock.
