---
version: 0.26.0
---

Bramble has a new look, and every Bramble app can now unlock with a security key.

- Bramble has a new look, with new colors, type and roomier screens. To keep the old one, choose Legacy under Colors in Settings → Appearance.
- Unlock with a security key, like a YubiKey, in every Bramble app: the browser extensions, the desktop app, iPhone (iOS 26.4 or later) and Android.
- With Lock when the screen locks on, Bramble also locks when your computer sleeps or switches to another user.
- Add a computer by typing the 16-digit code shown under the QR code.
- Pairing and sync are protected against future quantum computers: ML-KEM-768 seals the full pairing code, and sync between devices on this version runs Noise KKpsk2 with a key from your vault's group key.
- Exporting your vault, sending items or adding a new way to unlock now asks for your master password first.
- Links opened from the AppImage no longer crash your browser, and the tray icon starts in the right color.
- Bramble checks for updates once a day while it runs, not only when it opens.
- Security fixes throughout, such as keeping the vault key away from the app's screens and clearing it from memory when you lock.
