# Import fixtures

Sample export files, one per format we import, used by the unit tests in
`packages/core/src/import/` and the end-to-end specs in `e2e/extension/`.

Everything here is fake data except where noted below. Passwords are `123456` unless a spec
says otherwise.

## Credentials in this directory are deliberate, disposable, and worth understanding

Four files contain real private keys. That is the point of them: a passkey importer cannot be
tested against a key that is not a key, and a fabricated one would not prove we read what the
source application actually writes.

| File | Key | Why it is safe to commit |
|---|---|---|
| `bitwarden-passkeys.json` | P-256 | Generated for the tests, never registered anywhere |
| `keepass-passkeys.xml` / `.kdbx` | Ed25519 | Generated for the tests, never registered anywhere |
| `keepass-passkeys-real.kdbx` | Ed25519 | **Registered, but only to webauthn.io**, a public demo site, under a throwaway account |
| `protonpass-passkeys.zip` | P-256 | **Registered, but only to webauthn.io**, under a throwaway account (`testing`) |

**`keepass-passkeys-real.kdbx` is the one to read twice before touching.** It is a genuine KeePassXC 2.7.12
database, password `qwerty`, holding a passkey that really does authenticate to webauthn.io as
`testy`. It is committed on purpose:

- It is the only fixture KeePassXC itself wrote. `keepass-passkeys.kdbx` came from Bramble's own
  KDBX exporter, so on its own it cannot show that we read a real KeePassXC file rather than one
  shaped the way we happen to write them.
- Its KDF settings are a stock KeePassXC benchmark result (Argon2d, 64 MiB, 106 rounds), which is
  what issue #78 was actually about: the old per-axis ceiling of 64 rounds rejected it.
- The credential it protects is worth nothing. webauthn.io is a public demonstration site with no
  data behind it and an account anyone can create.

So: do not add a fixture with a key that guards anything real, do not reuse this database outside
these tests, and if you need a similar one, make a fresh throwaway rather than borrowing a key
from somewhere that matters.

## Provenance notes

`keepass-passkeys.kdbx` was written by Bramble's own KDBX exporter, not by `keepassxc-cli`. The
CLI's `import` subcommand produces an AES-KDF database, which our reader refuses by design, and it
exposes no way to choose Argon2. KeePassXC opens the result, which is the cross-check that it is a
real KDBX4 file and not merely one we can read.

`keepass.xml` carries all five predefined XML entities plus a numeric character reference in one
password, covering issue #79.

`roboform.csv` is invented data in the exact shape of a real RoboForm extension export: a BOM, the
fields column spilling over into one cell per field, and a safenote row shorter than the header.

`nordpass.csv` is invented data under the header NordPass writes today: a folder's own row, two
logins (one with an additional URL and custom fields), a note, a card and a personal info item.
docs/nordpass-import.md lists the samples it was checked against.

`msecure.csv` is invented data in the shape of an mSecure 6 and 7 export from the Mac app: the
banner, every row padded with commas to the widest, `\n` for a line break, quoted cells only
where they hold a comma, a multi-tag item, and a German secure note. docs/msecure-import.md lists
the real exports and samples it was checked against.

`protonpass-passkeys.zip` is a real Proton Pass 1.43.0 export, cut down to two test logins: the
webauthn.io passkey, and a login with three URLs (one with no scheme and a port). The user id,
item and share ids were replaced with fake ones and every other item was removed. The passkey
`content` is exactly as Proton wrote it.

`protonpass.zip` is invented data in the shape Proton Pass 1.43.0 writes: a login with an Exact
website, one with a Never website, a text file on a login and on a note, a card and a note.

`protonpass-files.zip` is a real Proton Pass 1.43.0 export cut down to two logins: `Test` with
`sample.pdf`, and `youtube.com` with an extensionless `README`, one website set to Never and one
to Exact. The user, item and share ids are fake, and each file name's share-id hash was
recomputed for the fake share id; the file-id half is Proton's. The file contents are fake.

`protonpass-vaults.zip` is `protonpass-files.zip` spread over the six vaults one Proton Pass
account can export, in the shape Proton's own export code writes (only the vaults the user owns,
every one of them, trashed items kept with state 2): Personal (`Test` and its `sample.pdf`),
Work (`youtube.com` and its `README`), 家族, a second Personal (`Forum` with a `sample.pdf` of
its own, and `Library`), Old (one trashed login) and Travel (empty). The share ids are fake and
each file name's share-id hash was recomputed for its vault. The second `sample.pdf`'s file-id
half and contents are invented.

`dashlane.zip` is invented data in the layout of a real Dashlane CSV export: five CSVs, one per
kind of item, with the headers and CRLF line endings Dashlane writes today.

`onepassword-files.1pux` is invented data with two files: `statement.pdf` on a field of the
Bank login, and `passport-scan.png`, the Passport Document item's own. Each sits at
`files/<documentId>__<fileName>`, the layout KeePassXC and Proton Pass read; neither file is
really a PDF or PNG, just a line of text the e2e checks byte for byte.

`onepassword-vaults.1pux` is invented data in the shape support.1password.com/1pux-format
documents, every account, vault and item attribute included: one account (Owusu Family) with
Personal (GitHub, Google, the Visa card), Shared (Home Wi-Fi, the Everyone vault), Work (Amazon)
and Travel, which is empty. It is for setting up a vault of each one with something in it. A
sanitized real two-vault export from 1Password read the same way through the parser, but it
isn't ours to commit.

`firefox.csv` is invented data in the exact shape of a real Firefox export (checked against one
from Firefox on macOS): every value quoted, null cells bare, CRLF and no newline at the end. Its
first row is Firefox's own account record, with a fake key in place of the Sync key a real export
carries there; the importer leaves it out.

`onepassword7-data.1pif` is invented data in the shape 1Password 7 for Mac writes: a folder, a
login with a one-time code in that folder, a card, a note, and a trashed note that must stay
behind. `onepassword7.zip` is the same data.1pif zipped inside its export folder, with an
attachment for the note under `attachments/<item uuid>/`, a thumbnail under `previews/`, and the
`__MACOSX/` copy Finder's Compress can add.
