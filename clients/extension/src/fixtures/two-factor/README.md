# Vaults that take the master password and a second factor

Made from the vault in `../old-vaults/1.52.0` by a separate implementation in Node, not by Bramble, so
they also check the bytes. `clients/cli/src/session/two-factor.integration.test.ts` opens them.

| File | How it opens |
|---|---|
| `on.bramble` | The password with a security key, a key file, or a secret one device holds; the emergency code alone |
| `backup.bramble` | The same without the device's secret |
| `backup-code-only.bramble` | The emergency code only |
| `mixed.bramble` | Also the password alone and a security key alone, as an older Bramble can leave it |
| `old-password.bramble` | The password alone; its two-factor slots take the password from before |
| `old-key.bramble` | Its key-file slot holds another vault key; its security key slot is good |
| `newer.bramble` | The emergency code, and a two-factor slot in a layout nothing reads yet |
| `vault.json` | The passwords, the emergency code, what the security key answers, the key file, and the login |

Everything here is throwaway and opens nothing else. Never edit or remake a file to make a test pass.
