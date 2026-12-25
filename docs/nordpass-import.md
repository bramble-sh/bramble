# NordPass import: the CSV format

What `import/nordpass.ts` has to cope with, and the evidence for each rule.

Fixture: `clients/extension/src/fixtures/imports/nordpass.csv`.

## What the export holds

NordPass exports one unencrypted CSV (desktop app or web vault: Settings → Import and Export →
Export items; the phone apps can't). It carries passwords, notes, cards, personal info and folders.
Passkeys, attachments, password history and, as far as anyone has reported, one-time codes stay
behind. The provider card says so for passkeys and attachments.

## Header

```
name,url,additional_urls,username,password,note,cardholdername,cardnumber,cvc,pin,expirydate,
zipcode,folder,full_name,phone_number,email,address1,address2,city,country,state,type,custom_fields
```

One header for every kind of item, read by name. Older exports lack `pin`, and before that
`additional_urls` and `custom_fields`; the oldest template also lacks `type`. NordPass's own import
template adds `totp`, so that column is read where it exists.

`NORDPASS_CSV` in `csv-format.ts` is signed by the card columns beside the login ones. All five of
Google's columns are in this header, so `GOOGLE_CSV` rejects `cardholdername`: without that, a
NordPass file given to the Google card came in without its cards, addresses, folders and custom
fields.

## Rows

| `type` | Becomes |
| --- | --- |
| `password` | login |
| `note` | note |
| `credit_card` | card; the PIN and postcode are fields, the PIN hidden |
| `identity` | identity, or a note with every detail when identities are off |
| `folder` | nothing: the items in it name it in `folder` |
| anything else | note with every filled column as a field, and the type as a `Type` field |
| blank | by the filled columns; a row with only a name is a folder's |

Any filled column a kind has no place for becomes a custom field, so nothing is lost. A row with
nothing but a type is skipped and counted.

- **`additional_urls`** is a JSON array of strings. Repeats of `url` are dropped.
- **`custom_fields`** is a JSON array of `{label, type, value}`, with `type` one of `text`, `hidden`
  or `date`. Hidden ones are masked. A date is kept as written: its format follows the app's
  language.
- A cell that doesn't hold that JSON is kept whole as a field, `custom_fields` masked, since it may
  hold a secret.
- **`expirydate`** is `MM/YY`, and has been seen as `MM / YY`. One that can't be read is a field.
- **`folder`** is the folder's own name, never a path, so a slash is part of it. One tag per item.

## Not seen

No real export has been run through this parser. An item kind newer than the five above, and a
one-time code in an export, would arrive as a note's or login's fields rather than be dropped.

## Provenance

The fixture is written from scratch with invented data. The rules were checked against:

- `ProtonMail/WebClients` `packages/pass/lib/import/providers/nordpass/` and its two sample exports
  (the older and current headers, folder rows, slashes in folder names, `date` fields)
- `bitwarden/clients` `libs/importer/src/importers/nordpass-csv-importer.ts` and its spec data (the
  header without `pin`, `MM / YY`, a folder row with no type)
