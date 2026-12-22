# Setting up a vault from another app's export

**Status:** built (ba7ed892, 04a4e86d), unreleased. Help text gated on both.

Someone leaving another password manager used to create an empty vault, save its emergency code,
open the vault, and only then find **Import from another app**. Setup now offers the import
itself: the setup screen's third tab, **Restore or import**, lists a Bramble backup first and every
app the import screen reads after it.

## One tab, two kinds of file

- A **Bramble backup** restores as the vault it was, under its own master password: the restore
  flow as before, now picked from this list. The welcome screen's link opens this tab too, and the
  standalone restore page is gone.
- **Another app's export** is read and previewed before any vault exists. The master-password form
  sits under the preview, and **Create vault** makes the vault that holds it. Duplicates are judged
  against the new, empty vault, never against whichever vault is open.

## The write waits for the new vault

`createVault` resolves a render before the app has moved to the new vault: `activeId`, and with it
the crypto, storage and entry mutations, still belong to the vault that was open. A write made then
goes through that binding (the trap in [multiple-vaults.md](multiple-vaults.md)). So `createVault`
returns the new vault's id, and the import writes only once `activeId` is that id and the vault is
open. The e2e that adds a vault from a KeePass file while another vault is open fails without it.

While the import creates and writes, the setup screen stays as it was when it started: no Cancel,
no tab change, and first vault or one more doesn't flip as the vault list grows. The emergency code
shows only after the write, then a finish screen that says what came in.

## Exports with several vaults

1Password (accounts, then vaults) and Proton Pass (vaults) keep items in vaults. Their parsers now
say which vault each item was in (`ImportResult.vaults`, only when there are two or more with
something in them). Two 1Password accounts' vaults of the same name take their account's name;
two vaults of one account, or two Proton vaults, can share a name too and keep it, told apart by
their place in the list. An empty vault isn't offered, and neither is a Proton vault holding only
trash. Proton exports only the vaults the user owns, so one shared with them isn't in the file.

- **The choice is inline**, a checkbox per vault in the preview, not a dialog over it: the preview
  already is the step where the user decides what comes in.
- **In setup, each kept vault becomes a Bramble vault**, named as the export names it, made one
  after another, each written once the app has moved to it. The last one made is open at the end.
- **Into an open vault**, the kept vaults' items all go into it, as before; leaving one out is the
  only change.
- **One master password and one emergency code for all of them.** `createVault` takes the code the
  first vault got, so the code shown once opens every vault the import made. Each vault still has
  its own key, and each slot its own salt and id: sharing the code exposes nothing that sharing the
  password doesn't, and it is one code to write down instead of several. A password per vault is
  possible later (one form per vault after the first); not built.
- **Proton's vault tag comes off.** Proton has no tags, so its parser tags each item with its
  vault's name. In a vault of its own that tag only repeats the vault's name, so setup removes it.
  1Password's tags are the user's own and stay.

## Every app, and the command line

The tab is the shared setup screen (`OptionsApp`'s `SetupShell`), so the extension, the desktop
app, iOS and Android all have it. The command-line app does the same with `bramble vault create
--import <file>` (docs/cli.md, "Vaults"), through the same `splitEachVault`, `keptVaults` and
`plannedVaults`: a vault of each kept vault, one master password and one emergency code, and a
terminal asked which vaults to make (`--skip-vault` without one).

The split is per vault in setup (`splitEachVault`): the same login in Personal and in Work goes
into both vaults it makes, where an import into one open vault keeps one copy.

## Not covered

- Bitwarden's organisation collections, LastPass shared folders and KeePass groups stay tags or
  folders: none is a vault in its app.
- An OS credential transfer that arrives with no vault on the device still says to set one up
  first; it could open this tab instead.
- Neither app's real multi-vault export has been through it yet. The fixtures are built from the
  sources each app's format comes from (1Password's published 1PUX format, Proton's export code
  and a real single-vault Proton export), and a sanitized real two-vault 1Password export parsed
  the same way; a real one from each app is still owed.
- If a write fails partway, the vaults made so far stay, the one that failed is empty, and the
  finish screen says to import the file again for what's missing.
