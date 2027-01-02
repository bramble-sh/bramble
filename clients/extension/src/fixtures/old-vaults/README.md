# Vaults that released versions made

One folder per release of the Chrome extension, with the files that release itself wrote. Today's
code has to open them: `clients/cli/src/session/old-vaults.integration.test.ts`.

| File | What it is |
|---|---|
| `empty.bramble` | A new vault that never held an entry |
| `vault.bramble` | One login. From 1.5.0 on, the exported backup is this same file |
| `vault-with-key.bramble` | The same vault with a security key added |
| `backup-with-attachment.bramble` | A backup carrying one attachment, from 1.41.0 on |
| `vault.json` | The password, the emergency code, the security key's answer, and the login |

The password, the emergency codes and the keys are throwaway: each vault was made in an empty
browser profile, and the security key is Chromium's virtual one. They open nothing else.

Never edit or regenerate a folder to make a test pass: that test is saying people's vaults from that
version stopped opening. To add a release:

    node scripts/capture-old-vaults.mjs 1.53.0
