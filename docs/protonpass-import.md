# Proton Pass import: the zip export

What `import/protonpass.ts` has to cope with, and the evidence for each rule. Passkeys have their
own section in [passkey-import.md](passkey-import.md#proton-pass).

Fixtures: `clients/extension/src/fixtures/imports/protonpass-passkeys.zip` (a passkey) and
`protonpass-files.zip` (attachments and website rules), both cut down from real Proton Pass 1.43.0
exports.

## The export is a zip

`Proton Pass/data.json` holds a `vaults` map, each vault with its `items`. Trashed items (`state`
2) are skipped. A passphrase-protected export holds `data.pgp` instead and is refused as not a
Proton export. Proton's CSV export is not read.

## Websites carry a rule each

A login's websites are in `content.autofillUrls`, each with a `mode`. The older `content.urls`
repeats only the Default ones, for importers that predate the rules (Proton's
`store/selectors/export.ts` says so), so reading only `urls` loses every website whose rule was
changed.

| `mode` | Proton calls it | Becomes |
| --- | --- | --- |
| 0 | Default | a website with no explicit `urlMatches` entry |
| 1 | Exact (host) | a website with `urlMatches` set to `host` |
| 2 | Never | a website with `urlMatches` set to `never` |
| 3 | Starts with | a website with `urlMatches` set to `startsWith` |
| 4 | Pattern | a website with no `urlMatches` entry, counted in a warning |
| 5 | Regular expression | a website with `urlMatches` set to `regex` |
| 6 | Exact path | a website with `urlMatches` set to `exact` |

Each login with any non-default rule (supported or not) also gets `subdomainMatch: "exact"` as a
fallback for older Bramble clients that ignore `urlMatches`, and any default URLs on that login
explicitly receive `baseDomain` so they keep matching subdomains on current clients. Unsupported
modes such as Pattern (mode 4) or unknown numeric values are kept as written and counted in a
warning. Imported regular expressions rejected by `validateRegex` are kept as written and counted
in a warning. A website only `urls` lists is kept too, so an older export loses nothing.

## Identities

With identities on ([identities.md](identities.md)), an identity item becomes an identity. Its
other details (gender, the work email and phones, social handles, document numbers) are fields
under Proton's own names for them (`X handle`, `Passport number`), document numbers hidden, and
its extra details and sections follow. A full name that says more than the first and last name is
kept as a field.

## Files sit beside data.json

Proton writes files only when the export's file attachments option is on, and not in a CSV. Each
item lists its files in `files`, and each is stored at `Proton Pass/files/<that name>`, with `/`
and `\` turned into `_` (Proton's `sanitizeFileName`).

The listed name is `<base>.<hash of the share id><hash of the file id><ext>`, where `ext` is the
last `.xxx` and each hash is `Math.abs(getHashCode(id)).toString(16)`, the Java string hash as a
32-bit int (`lib/file-attachments/helpers.ts`). The share id is on the item, so its half can be
recomputed exactly and the original name recovered; a name that doesn't fit is kept as exported.
A listed file the zip doesn't hold is counted in a warning.

**Status:** checked against a real export with three files, including one with no extension.
