# Identities

Status: phases 0 to 2 built, 2026-12-03, behind the `identityEntries` flag (off). Android (phase 3)
is not started; iOS (phase 4) inserts one value at a time. Issue #175.

An **identity** is an entry that answers what forms ask about a person: name, email, phone,
company, postal address and birthday. People keep more than one (personal, work, a parent they fill
forms for), so a pick chooses the identity and fills the whole section of the form it was made from,
the way a card pick fills a card form. This doc covers the entry type, how older apps are kept safe
while it rolls out, and the part that decides whether it is any good: which field on a page asks for
which detail, and what gets written into it.

## Goals, non-goals and anti-goals

**Goals**

- A new entry type, **Identity**, on every app: create, view, edit, copy, search, filter, archive,
  move, sync, import and export.
- The browser extension fills name, email, phone, company, address and birthday fields from one
  pick per form section, in Chromium and Firefox.
- Detection that is measured rather than hoped for: scored against a public corpus of real forms
  and against Bramble's own captured pages, in the eight languages Bramble ships and the others the
  corpus covers.
- Several identities, with the one last used on a site listed first.
- Android autofill (phase 3) and iOS text insertion (phase 4).

**Not in the first release**

- Offering to save an identity from a form someone typed. Identities come from the app or an
  import.
- Filling across frames, driving a site's own address suggestions, or operating custom dropdowns
  that have no native control behind them.
- Passport, driving licence, health card and tax numbers as fill targets. They sit on an identity as
  hidden custom fields: copied, never filled.
- Job title, gender, nickname, a second phone or email as fields of their own. Custom fields hold
  them.
- Converting the notes that earlier imports made out of identity records.

**Anti-goals.** Any of these makes the feature a failure even if it otherwise works:

- An identity offered where the form isn't asking about the person: a newsletter box, a search, a
  store locator, a crypto withdrawal address, a gift recipient.
- A value written into a field the person can't see.
- A wrong value written: a truncated street, the wrong province, a name in a phonetic reading box.
  An empty field is always better than a wrong one.
- An older Bramble that crashes, or quietly turns an identity into something else, when one arrives
  by sync.
- Overwriting something the person typed, other than in the field they picked from.

## What an identity holds

```ts
interface IdentityEntryData extends BaseEntryData {
	type: "identity";
	person?: { title?: string; first?: string; middle?: string; last?: string };
	email?: string;
	phone?: string;
	company?: string;
	address?: {
		street?: string; // one line per line of the address
		city?: string;
		region?: string; // province, state, county
		postalCode?: string;
		country?: string; // ISO 3166-1 alpha-2 when known
	};
	birthday?: string; // YYYY-MM-DD
}
```

`name`, `notes`, `tags` and `customFields` come from the base, as for every type. `name` is the
entry's own title ("Personal", "Work"), so the person's name lives in `person`.

- **The full name is never stored.** It is composed when a form asks for one: first, middle and last
  joined with spaces, or last then first with no space between when they are written in Han, kana
  or Hangul, which is how those names are written whole.
- **The street is one multi-line value**, as HTML's `street-address` is, rather than numbered
  lines. Forms that number their lines get them by splitting (see "Values"), an import with three
  address lines keeps all three, and the editor is one box that grows.
- **`region` and `postalCode` are kept as typed.** Matching a form's province list works from what
  was typed in either direction (`ON` or `Ontario`), so nothing is normalized on save.
- **`country` is a code** when the app can resolve what it was given, which is what makes dropdown
  matching work in any language. An imported country the app can't resolve is kept exactly as
  written, and fills as text.
- **The phone is kept as typed.** Its other forms (international, national, digits only, split into
  parts) are derived when a form needs them.
- **Identity documents are hidden custom fields**, under the names an import gave them. An
  identity's custom fields, hidden or not, are copied from the app and never filled, so none of them
  reach the autofill index.

Nothing derived is stored. The full name, the phone's forms and a street split into name and house
number all come from what was typed, at fill time, so an edit never has to keep two copies in step.

### Why `person` and `address` are nested

Sync combines concurrent edits part by part ([sync-conflicts.md](sync-conflicts.md)): each field is
its own part unless its type groups fields in `GROUPS` (`core/vault/parts.ts`). A street changed on
one device and a city on another must not be combined into an address that exists nowhere, and the
same goes for a name. Grouping through `GROUPS` would change the combine rules, which are a wire
protocol (`COMBINE_RULES_VERSION`), and an older build that doesn't know the type would still
combine field by field and write a different version. A nested object is one part on every build,
old or new, so the grouping comes free and the rules don't change.

The edit form saves the opened version with the form's fields laid over it (7797ce90), so a field a
later build adds survives an edit from an earlier one. That works at the top level only. The
identity edit also lays `person` and `address` over the opened version's one level down, so a
subfield a later build adds to the address survives as well.

## Rolling out without breaking older apps

Every current build shows an entry of an unknown type with the login mode: `getEntryMode` falls
back to `loginMode`, whose `row` calls `login.urls.map`. One identity arriving by sync throws in
`toListItem` and takes the vault list down to the error screen, on every device that hasn't
updated. A build that got past the list would be worse: its edit lays the login form over the
identity and turns it into a login carrying the identity's fields.

So identities ship in this order:

1. **The guard (release G, all five targets).** An entry of a type the build doesn't know is listed
   as a row that says it needs a newer Bramble: no copy items, no edit, and a detail that shows its
   name and that message. One entry that fails to project can no longer take the list down. Every
   path that handles entries by type keeps an unknown one byte for byte: archive, move and copy
   between vaults, combine vaults, sync. Exports carry it: `.bramble` as it is, KDBX and CXF with
   each of its fields as a custom field (nested ones flattened), so no export drops data it doesn't
   understand.
2. **A build flag**, `identityEntries` in `flags.json`, default off and overridable in the dev flags
   panel. Off hides Identity from the add menu and the type filter, and importers keep making notes.
   Detection and fill code can ship dark behind it.
3. **The flip**, once G has been out on every target for at least four weeks. G went out on
   2026-12-04 (Chrome 1.47.0, Firefox 1.44.0, Android 0.38.0, desktop 0.25.0, iOS 1.33.0), so that
   is 2027-01-01 at the earliest. Desktop and extension builds update themselves, TestFlight builds
   expire after 90 days, and the Android app shows its update card.

A device still on a build older than G when the flag flips can't open its vault list until it
updates. That failure is loud and loses nothing, where a quiet rewrite of the entry would not be.
A capability each device advertises in the roster would let the app refuse to create identities
until every paired device can show them. It adds a roster field and a refusal path for one rollout,
so it isn't planned; it is the step to take if a later type needs a harder guarantee.

## Where identities fill

| Where | How | Phase |
| --- | --- | --- |
| Chrome and Firefox extension | One pick fills the form section, every field at once | 2 |
| Android | Autofill datasets, one per identity, filling every identity field the app or browser reports | 3 |
| iOS | Long-press a field, AutoFill, Passwords, Bramble: insert one value (iOS 18 text insertion) | 4 |
| Desktop app | Create, view and copy. It has no page of its own to fill | 1 |

Every app copies any value from the detail view and the row's copy menu (name, email, phone,
address).

## Detecting an identity form

Detection answers three questions in order: what does each field ask for (its **slot**), which
fields belong together (the **section**), and is this section really asking about the person (the
**gate**). It runs in `parsePageFields` after the login, card and one-time-code detectors, and adds
a list of identity sections to `PageFieldModel`.

### Slots

| Slot | Parts | `autocomplete` tokens |
| --- | --- | --- |
| name | full, title, first, middle, middle initial, last, first and second surname | `name`, `honorific-prefix`, `given-name`, `additional-name`, `family-name` |
| email | address, confirmation | `email` |
| phone | whole, country code, national number, area code, local number, local prefix, local suffix, extension | `tel`, `tel-country-code`, `tel-national`, `tel-area-code`, `tel-local`, `tel-local-prefix`, `tel-local-suffix`, `tel-extension` |
| company | | `organization` |
| street | all lines, line 1, line 2, line 3, street name, house number | `street-address`, `address-line1`, `address-line2`, `address-line3` |
| city | | `address-level2` |
| region | | `address-level1` |
| postal code | whole, first part, second part | `postal-code` |
| country | | `country`, `country-name` |
| birthday | whole, day, month, year | `bday`, `bday-day`, `bday-month`, `bday-year` |

Fields that ask for something an identity doesn't hold are recognized, so nothing else claims them,
and left alone: `honorific-suffix`, `nickname`, `organization-title`, `sex`, `url`, `photo`, `impp`,
`address-level3`, `address-level4`, and the credential, payment and transaction tokens.

### Reading one field

The fields considered are text-like `input`s, `select`s and `textarea`s, collected once per parse
through the existing `PageScan` (selects and textareas lazily, as the card expiry's selects are).
Signals, strongest first:

1. **The `autocomplete` attribute**, parsed with the HTML grammar: an optional `section-*`, an
   optional `shipping` or `billing`, an optional `home`, `work`, `mobile`, `fax` or `pager`, then
   the field name. It is read from the attribute itself, because the spec has the `autocomplete`
   property return an empty string for values it doesn't recognize. `on`, `off` and unknown words
   say nothing. A token decides the slot unless the element contradicts it (an `email` token on a
   `select`).
2. **The input type.** `email` is an email; `tel` is a phone, its part decided by length and
   neighbours; `date` is a birthday only with a birth word in its labels.
3. **Attributes.** `name` and `id` are split into words at camelCase, `_`, `-`, `.`, `$` and
   brackets, so `billing[address][postcode]`, `ctl00$Main$txtZipCode` and
   `shippingAddress.firstName` read as words. Then `placeholder`, `aria-label` and `title`.
4. **Labels**: `label[for]`, a wrapping `label`, `aria-labelledby`, which is what `labelText` reads
   today.
5. **The nearest text**, only when 3 and 4 found nothing: the text just before the field in its
   parent, the previous cell of a table row, the `dt` before a `dd`, or the parent's previous
   sibling. At most 60 characters, and never reaching past another field.
6. **Structure.** A run of boxes with `maxlength` 3, 3 and 4 is a North American phone; 5 then 4 is a
   ZIP+4. A select's options say what it is: twelve month names, the numbers 1 to 31, years that end
   this year or earlier and reach back decades, a list of countries, honorifics. A bare "Name" right
   after a first-name field is the last name.

Text is lower-cased, Latin diacritics are folded (`é` to `e`, `ß` to `ss`) and punctuation becomes
spaces. Hangul, kana, Han and Bengali are left composed.

### The lexicon

One table per slot, one entry per language, kept in a data file the extension and the Android app
both read. A term is **strong**, naming the slot on its own ("postal code", "Postleitzahl",
"우편번호"), or **weak**, counting only beside other address fields ("CP", "PIN code", "CAP").
Every slot has negatives. The conventions of the existing lexicons carry over
([field-detection.md](field-detection.md)): every term stands alone, short ASCII terms are
word-bounded, CJK terms are not.

Languages: Bramble's eight (en, de, es, fr, it, pt, ko, bn) first, then the corpus's others (ja,
zh, nl, sv, ru, pl, tr). The table grows the way `OTP_HINT_RE` did: a failing corpus or fixture row
first, then the term.

Where a word means different things, this decides:

| Word | Means | Except |
| --- | --- | --- |
| Name | full name | the section also asks for a first name: then it is the last name (German forms ask "Vorname" then "Name"). Never beside user, display, account, company, card, file or pet |
| Nom (fr) | last name | "Nom complet", "Nom d'utilisateur", "Nom de la société" |
| Nombre (es), Nome (it, pt) | first name beside an "Apellido", "Cognome" or "Sobrenome" field | otherwise full name |
| Title, Titel, Titre | honorific, only on a select of honorifics or a short box just before a name | a job title or a review title: left alone |
| Address, Adresse, Dirección | street | email, IP, MAC, web, wallet, bitcoin and server addresses; address book |
| State | region | statement, status, state ID |
| Land (de, nl, sv) | country | Landmark, Landline, Landkreis |
| Country | country | of birth, of citizenship, of issue. "Country code" is the phone's |
| City, Ort, Ville | city | of birth, place of birth. Suburb (Australia) is the city |
| Zip | postal code | zip file, zip archive |
| PIN code (India) | postal code, beside other address fields only | anywhere else it is a PIN, which an identity never fills |
| フリガナ, カナ, phonetic, 읽기 | a reading of the name | never filled: an identity has no readings |
| Recipient, 받는 사람, 수령인, 收货人, 受取人, Empfänger, destinataire | the person's own shipping name (or phone) | the section is a gift's (below) |
| Emergency contact, next of kin, beneficiary, spouse, partner, referral, reference, a friend's | someone else | never an identity field |
| Name on card, cardholder | the card's | never an identity field |

"Recipient" can't be a word that blocks a field: Korean, Chinese and Japanese checkouts label the
buyer's own shipping name and phone with it, and so do many German and French ones. A gift is told
apart by its section instead: gift wording in the section's fields, legend or heading, or a gift
message box beside them, and the section is not offered. Chromium's corpus can't catch a mistake
here (its Korean and Chinese forms say 성명 and 姓名), so Bramble's own fixtures carry real checkout
labels in those languages.

### Sections

A section is the set of fields one pick fills:

1. Fields are grouped by form. Fields outside any form count as one form.
2. Within a form, by `section-*` token, then by `shipping` and `billing`.
3. Within a group, a new section starts where a slot repeats: a second first line of a street or a
   second postal code means billing has started. A confirmation email, the parts of one split phone,
   postal code or birthday, and the lines of one street are not repeats.

Only rendered fields count, so the billing block that a "same as shipping" box hides is not a
section, and of twin forms the one on screen is taken ([field-detection.md](field-detection.md),
"One document, two credential forms"). A pick fills the section of the field it was made from.

### When a section is an identity form

Until an identity has reached this device's autofill index (`pref.identityAutofillSeen`), a page
whose only fillable fields are identity fields asks for no matches; it asks the moment one
arrives. A section is offered when its rendered fields have:

- two different address slots (street, city, region, postal code, country), or
- three different slots of any kind, with first and last name counting separately and a split phone
  counting once,

and at least one of those came from a strong signal: a token, an `email` or `tel` type, or a strong
term. Never offered: a section with a `current-password` field (a sign-in), a search form
(`role=search`, a `type=search` box, "search" in the form's name or action), a gift's section (gift
wording in its fields, legend or heading, or a gift message box beside them), a section of one
field.

| Form | Slots | Offered |
| --- | --- | --- |
| Newsletter: first name, email | 2 | no |
| Comment: name, email, website | 2 | no |
| Store locator: postal code | 1 | no |
| Shipping estimate: country, postal code | 2 address | yes |
| Contact: name, email, phone, message | 3 | yes |
| Sign-up: first, last, email, password | 3 | yes, on the identity fields |
| Sign-in: email, password | | never |
| Checkout: email, shipping address, billing address | | yes, as two sections |

### Which detector wins a field

1. A password field is login's.
2. A card field on a card form is card's. A cardholder name is never an identity's, even where the
   card form fails its own gate.
3. A one-time-code field is OTP's.
4. The login's username box stays login's, with two exceptions where it is identity's: the form has
   no password field and the box sits in an identity section (a guest checkout's email), or the form
   creates an account and the box is an email in an identity section.
5. An identity slot in a section that passed the gate is identity's.

`kindOf` gains `"identity"`. Selects and textareas are fill targets only; the menu opens from text
inputs.

**Account creation forms change.** [autofill.md](autofill.md), "The rest of an account-creation form
offers nothing", becomes: the identity fields of a sign-up offer identities, and its email box offers
identities with the alias row after them. Picking an identity there fills the name, email, phone
and birthday the form asks for and never touches a password field.

## Filling a section

The background returns the values (see "Privacy and the threat model") and the content script
writes them, because only the page knows each field's limits and options.

### Which fields are written

- **Visible and real**: a box at least 10 by 10 CSS pixels that a person sees or gets to by scrolling
  down, on the page or in a panel (`isInReach`), with nothing of the page's drawn over it (`isCovered`;
  both in [autofill.md](autofill.md), "Boxes nobody can see"). A 1-pixel box, one beside the page on
  either side, one in a collapsed panel and one under a clip or a cover are skipped. This is what
  stops a form from showing a name box while collecting the address through boxes nobody sees. It
  goes by layout, not by how a box is painted, so what bounds a pick is still the menu's last line.
- **What was in plain view when the person picked stays writable**: a checkout may put a sheet over
  the whole form while it works out shipping for the new country. A box that arrives under such a
  sheet is written once it lifts, until the second pass ends.
- **One exception**: a `select` that a dropdown widget has hidden and drawn its own control over
  (the select is visually hidden, `tabindex="-1"` or `aria-hidden`, and a rendered `role=combobox`
  or the widget's container sits beside it, the Select2 and Chosen pattern). The widget follows the
  select's `change`, and a select can only take an option the page itself offers.
- Not `disabled`, not `readonly`.
- **Not holding what the person typed** in this page visit (a trusted `input` event on it), except
  the field the pick came from, which is always written. A box they typed in and emptied again is
  written.
- **Values an earlier pick wrote are replaced**, so switching identities swaps everything. Where the
  new identity has nothing for a field the last pick wrote, or nothing that fits it, the field is
  emptied: one identity's details are never left in another's form.
- A slot the identity has nothing for otherwise leaves its field as it is.

### Values

| Slot | What is written |
| --- | --- |
| full name | composed (see "What an identity holds") |
| middle initial | the first letter of the middle name, for a box marked as an initial or with `maxlength` 1 |
| first and second surname | the last name split at its first space, for forms that ask for two |
| street, all lines | the lines joined with a newline in a `textarea`, with ", " in a single-line box |
| street lines 1 to 3 | a line each. When the form has fewer boxes than the address has lines, the last box takes the rest joined with ", " |
| street name, house number | only when a form asks for them apart: line 1 split where the number is written for the identity's country (first in North America, the UK, Ireland, France and Australia; last in Germany, Austria, Switzerland, the Netherlands, Belgium, Scandinavia, Italy, Spain, Portugal and Brazil). If line 1 doesn't split cleanly, the street name box gets the whole line and the number box stays empty |
| city | as stored |
| region | as stored, or its code or full name for countries with a list (Canada, the United States and Australia to start) |
| postal code | as stored, or without its space. A ZIP+4 gives its first five digits to a five-digit box. Split boxes take the code at its space or hyphen, else by either box's `maxlength`, else by its shape: five and four for a ZIP+4, three and four for a Japanese code, four and two for a Dutch one, otherwise all but the last three |
| country | the code, the three-letter code, the numeric code, its name in the page's language, the browser's language and English, its ISO short name ("Korea, Republic of"), and a short list of other names ("USA", "UK", "Holland") |
| phone | see below |
| birthday | `YYYY-MM-DD` in a date box; in a text box, the order its placeholder or pattern shows ("MM/DD/YYYY", "TT.MM.JJJJ", "JJ/MM/AAAA") or its label spells out ("Date of birth (DD/MM/YYYY)"), else the page language's date order. English without a region (`en`) doesn't say which comes first, so there a date whose day and month could be read either way goes in as `YYYY-MM-DD`. Selects take the day, the month (as a number or a name) and the year |
| email | as stored, in the confirmation box too |
| company | as stored |

**Phone.** One function, `phoneForms`, gives every form a field can take: international
(`+1 416 555 0100`: as typed when it was typed with a `+`, otherwise `+`, the country's calling code
and the national number without its trunk prefix), national (as typed when it was typed without a
`+`, otherwise the trunk prefix and the national number), each of those as digits only, the calling
code with and without `+`, and for a North American number its area code, prefix and line number.
An extension typed after "ext" or "x" goes to an extension box and is left out of the rest. A single
phone box takes the national form when the section has its own country code field or the section's
country is the identity's, and the international form when its country is another. A section with
no country and no country code field gets the number as the person typed it, extension aside: there
is nothing to say which form the site expects. A phone box inside a dial-code
widget (a flag button beside the box) takes the international form, which those widgets read to set
their own country.

The calling codes and trunk prefixes are a table inside Bramble: prefix `0` for most of the world;
none for North America, Spain, Portugal, Greece and Scandinavia; `0` kept in the international form
for Italy; `8` for Russia and Kazakhstan; `06` for Hungary. If the table proves wrong in practice, a
phone metadata library in the background replaces it, and nothing outside `phoneForms` changes.

### Fitting a value to a field

Each slot gives its forms in order of preference, and the first one the field accepts is written:

- **the input type**: `email`, `tel`, `number`, `date`;
- **`maxlength`**: a value is never cut short. A value with no form that fits leaves the field
  empty. The middle initial is the one value shortened on purpose;
- **`pattern`**, tested whole with the `v` flag as the browser tests it. A form that matches is
  preferred; if none matches, the preferred form that fits is written and the page's own validation
  shows the problem. An invalid pattern is ignored.

### Choosing an option

One option chooser replaces the card expiry's `chooseOption`, so every select goes through one
writer. Option values and text are normalized as labels are, and each of the value's candidates is
tried against the options in tiers, stopping at the first tier where **exactly one** option
matches:

1. the value equals a code (`CA`, `CAN`, `124`, `ON`);
2. the text equals a name;
3. the text equals a name once parentheses, flags and dial codes are dropped ("Canada (+1)",
   "🇨🇦 Canada");
4. the text starts with the name as a whole word ("Ontario - ON").

A tie is not a match. A placeholder option (an empty value, a disabled first option, "Select…") is
never chosen. If nothing matches, the select is left alone, as the expiry already is.

### Order, re-renders and the second pass

Changing a country often rebuilds the form: the province list is replaced, the postal code's label
changes, fields appear. So the country is written first. The fill then waits until the section has
had no DOM changes for 100 ms (at most 1 s), reads the section again, writes the region, then
everything else in document order.

For 1.5 s after that (by the clock), a field of the section that the page empties, rebuilds, adds or
reveals is written once more, and a field nothing fitted is tried again whenever the page changes
(a province list that arrives late, or is filled in where it stands). A field is known by its slot
and its place among the section's fields with that slot, so a box the page replaces on every change
is still the same field: no field is written more than twice by one pick, and one the page leaves
empty is named on the chip as not filled. The page is watched from before the first write, the
attributes that show and hide fields (`class`, `style`, `hidden`, `aria-hidden`, `disabled`,
`readonly`, `type`) included.

A trusted keypress, click or input anywhere on the page, or the window losing focus, ends the second
pass: the person has taken over, and what the first pass started still finishes. A lock, autofill
switched off, `pagehide`, the page hidden and another pick end the whole fill, and a fill ended that
way says nothing on the chip.

A field that appears after the pick may ask for a detail the pick never fetched: a German shop's
form has no province until a Canadian identity's country is written. The first answer carries a
**pick token**, which the background holds with the tab, the frame, the entry, the kinds of detail
the menu's last line named, and an expiry at the end of the second pass. The content script asks
again with it for the new fields' slots, and the background answers only for that entry and that
frame, before the expiry, and only within those kinds. So the province is fetched because the line
said "address", while a birthday box that appears after the pick stays empty because it didn't say
"birthday". The line is the limit of what one pick can send.

A form that keeps its address fields hidden until a postcode lookup or an "enter it manually" link
reveals them gets the postcode on the first pick and the rest on a second pick once they show.

### Writing

Inputs go through `fillField` (the native setter, then `beforeinput`, `input` and `change`),
textareas through the same events with the `HTMLTextAreaElement` setter, and selects through the
native setter with `input` and `change`. The fill doesn't move focus, so the caret stays where the
person picked.

### What the person is told

The pick chip shows the identity's name, as for every pick. When a field the section asks for
couldn't be filled (no form of the value fit it, or no option matched), the chip says so in a few
words ("Province not filled", "2 fields not filled") and the live region reads it out. Fields the
identity has nothing for don't count.

## The menu

- **Marks.** Icon mode draws one mark per identity section, on its first text field, and one on the
  field the person is in. A mark in every box of a long address form would be noise, which is why a
  code widget takes one mark too. The badge counts identities.
- **Rows.** The identity's name, with the person's full name and city beneath it (the email when
  there is no address). The identity last used on this site comes first, marked "Used here", then
  the rest by name.
- **A last line says what the site will get**: "Fills name, email, phone and address", built from
  the section's slots before the pick, so a form that asks for more than it seems to says so. The
  pick is held to it: the content script remembers the kinds of detail the line named and asks for
  the slots of those kinds only, whatever the form has become by then. While the menu stays open the
  line can lose a kind but never gain one, so what the person read is still the most they send. The
  next menu reads the form afresh.
- **Focus mode** opens the menu on an identity field while the field is empty and the section hasn't
  been filled in this visit, so tabbing through a long form doesn't reopen it at every box.
- **Keyboard.** `Alt+ArrowDown` opens it and Enter on a highlighted row fills, as for logins.
- **Shortcut mode.** The fill command on an identity field opens the menu. It never fills an
  identity by itself, as it never fills a card: the page chose which field has focus, and an
  identity, like a card, has no site check behind it, so the pick is made in the menu, with the
  menu's protections.
- **No identities, nothing.** No marks, no menu, no setting to find. Someone who never makes an
  identity never sees any of this.
- **Locked: nothing**, in every mode. Telling a locked vault that holds identities from one that
  holds none would mean keeping "this vault has identities" outside the encrypted vault, and showing
  an unlock row on every checkout to everyone would break the rule above. Unlocking from the toolbar
  brings the marks back without a reload.
- **Last used here** reuses the login carry ([autofill.md](autofill.md), "Last used here"): an entry
  id and a registrable domain in `chrome.storage.session`, for the active vault, cleared on lock.
  Per site rather than per tab, because a checkout's shipping and billing steps are often separate
  pages.

There's no separate switch for identities. "Autofill on web pages" covers them, and having none
turns them off.

## Privacy and the threat model

Identities are offered on every site, as cards are, so they get the card's defenses
([autofill.md](autofill.md), "Threat model"): a pick has to be a trusted gesture in the
extension-origin frame, arriving over the private channel, on a menu kept on top of the page that the
user can see, after the early-click wait for a click. On top of those:

- **Only visible fields are filled** (above). The hidden-field trick is aimed at exactly this kind
  of fill.
- **Only what the section asks for leaves the background.** `AUTOFILL_SELECT` for an identity names
  the section's slots, those of the kinds the menu's last line named, and the background returns those
  values and no others. A form that asks for
  a name and an email never gets the birthday or the address into the page's process, not even into
  the content script's world. Fields that appear after the pick are fetched with its pick token,
  within the kinds of detail the menu named (see "Order, re-renders and the second pass").
- **The fill command doesn't fill identities**; it opens the menu (see "The menu").
- **The summary before the pick** is the identity's name, full name and city.
- **One frame.** A pick fills the frame it was made in, as for cards.
- **Custom fields never fill**, so a pick can't send an identity document's number, and nothing
  outside the section's slots leaves the background.
- **The index** holds identities in background memory while unlocked, as it holds cards, and is
  cleared on lock. The three places that build it ([autofill.md](autofill.md), "The index") all
  learn the type, and all leave archived identities out.
- **Last used here** stores an entry id and a domain in memory, never a value.

## The browser's own address autofill

While the picker is anchored it writes `autocomplete="off"` on its field so the browser's own
dropdown stays out of the way, but never over a token that detection reads (`LOAD_BEARING_TOKEN_RE`,
[autofill.md](autofill.md)). Under an identity menu the identity tokens are kept the same way
(`IDENTITY_TOKEN_RE`, every one but `email`), so on those fields the browser's address dropdown
would open beside Bramble's. Any other menu on such a box quiets them, as before. On Chromium the **Default password manager** switch therefore
also turns the browser's address autofill off (`autofillAddressEnabled`), from the first time an
identity is in this device's autofill index. Until then it leaves addresses alone, as
[default-password-manager.md](default-password-manager.md) says today. Firefox has no API for its
address autofill, so the help article says where to turn it off.

## Measuring detection

**Chromium's heuristics corpus.** Chromium keeps 184 real forms (checkouts, registrations, the
forms behind its own bug reports, and forms in German, Spanish, French, Italian, Japanese, Korean,
Portuguese, Russian, Chinese, Turkish, Hindi, Indonesian and Malayalam), each with the type it
expects for every field and the section it expects it in
(`components/test/data/autofill/heuristics`, BSD licensed). It is vendored at a pinned commit under
`clients/extension/src/fixtures/heuristics/` with its licence. A vitest runs the detector over every
form, maps Chromium's types to slots, and reports precision and recall per slot and whether sections
split where the corpus says.

- The scores are checked in, and the test fails when one drops.
- **Hard zero**: no field the corpus types as a card field, a username, a password, a search term or
  a price is ever an identity field.
- Where Bramble deliberately disagrees with the corpus, the row and the reason are kept in one file
  beside it.
- Targets to start from: precision 0.97 and recall 0.90 on every slot, and sections as the corpus
  has them.

**Bramble's own pages** (`fixtures/sites`): checkouts on Shopify, WooCommerce, Magento and
BigCommerce, Stripe's address element frame, account sign-ups with birthday selects, forms in each
of Bramble's languages plus Japanese with its reading boxes, and Korean, Chinese and Japanese
checkouts that label the buyer's own name and phone "recipient". And the negatives the anti-goals
name: a crypto withdrawal form, a people search, a gift recipient form, a newsletter box, a store
locator, sign-in pages. Each of these is exact, not scored.

**Both directions per language** (`identity.i18n.dom.test.ts`), as `detection.i18n.dom.test.ts`
does for usernames: every term must claim its field, and must not claim the look-alikes in the
table above.

**Live pages.** HAR replays (`e2e/hars`) of a Shopify checkout that rebuilds itself on a country
change, a WooCommerce checkout with a Select2 country, and a React design-system form, so the second
pass and the write path are tested against the sites' own code.

**Cost.** `detection.perf.dom.test.ts` gains the identity pass: its work must track the number of
fields, not the size of the page. Labels become one index per parse (the `label[for]` part of
[field-inventory.md](field-inventory.md)) instead of a document query per field, since identity
detection asks for every field's label.

**Where it stands (2026-12-03).** On Chromium's corpus, with sections gated as above:

| Slot | Precision | Recall | Short of the targets because |
| --- | --- | --- | --- |
| name.first, name.last | .978, .985 | .886, .897 | forms in Russian, Turkish, Hindi, Malayalam and Indonesian, outside the lexicon |
| name.full | .821 | .793 | a second "이름" box the corpus leaves untyped; "First and Last Name" boxes it leaves untyped |
| email | .993 | .713 | the gate: a lone email box (newsletters, step one of a login) is never offered, and the corpus types every one |
| phone | .900 | .867 | phone lists of saved numbers read as phones; the gate on two-detail forms |
| phone parts | 1.0 (ext .893) | .27 to .82 | the corpus types split phones by position and fills by maxlength (8 rows recorded as disagreements) |
| company, city, postal | 1.0, .986, 1.0 | .863, .897, .828 | the gate on small forms; unlabelled boxes in other languages |
| region | .957 | .830 | "Other state/province" boxes, shown only for other countries, read as the region |
| country | 1.0 | .687 | country lists on forms the gate refuses (a lone country, a locale picker) |
| street lines | .944, .917, .875 | .918, .933, .636 | the corpus numbers an apartment box line 2 and the next address box line 3, Bramble by the labels |
| street name, number | 1.0 | .60 | five rows in all |
| title, middle | 1.0 | .667, 1.0 | three title rows; the corpus rarely types titles (untyped ones aren't scored) |

Section agreement is .866. 264 corpus rows name no field Bramble can find and aren't scored. The
baseline (`heuristics-baseline.json`) holds these numbers so none can fall.

Nine of the pages above are captured (Shopify in Canada, French Canada and Germany, BigCommerce,
Stripe's address frame, Rakuten's sign-up with its kana boxes, Roblox's birthday selects, a people
search, a store locator) and asserted field by field. WooCommerce, Magento, the other languages, the
recipient checkouts and the remaining negatives sit behind a cart, a sign-in or a phone check, and
are captured by hand with `scripts/capture-fixture.mjs --manual`. The HAR replays wait for the same;
until then `e2e/extension/identity-fill.spec.ts` drives a checkout whose own script rebuilds its
province list on a country change, a Select2 list and a sign-up in a browser.

The identity pass's selector work is the same on a 50,000-element page as on a small one. With
`e2e/perf/page-blocking.mjs` on its default page, the extension's blocking time over the page alone
was 358 ms with the identity pass switched off and 129 ms and -56 ms in two runs with it on: within
the page's run-to-run noise.

## Importing and exporting

- **Importers** whose formats carry an identity or address record map it to an identity: the name's
  parts, the first email and phone (any others as custom fields), company, the address lines as the
  street, city, region, postal code, country (resolved to a code when it is a code or a name in any
  language the app speaks, kept as written otherwise), and birthday (read in the format's own date
  shape, or any date only one order can read; kept as a custom field when it could be read two
  ways). A title written in capitals or lower case reads as people write it (`MR` and `mrs` as `Mr`
  and `Mrs`). Everything else becomes a custom field under the name the source app shows it by
  (`Passport number`, not `passportNumber`), a full name that says more than its parts included, and
  identity document numbers become hidden ones. Per format, with the identities flag on:

  | Format | Identity records |
  | --- | --- |
  | Bitwarden | type 4 items |
  | 1Password `.1pux`, `.1pif` | Identity items; an email or phone kept in a field the person added counts when the built-in one is empty |
  | Proton Pass | identity items, their extra details and sections as custom fields |
  | Enpass | the `identity.default` template, read by the template's field ids (the same in every language), by label only in an export without them; the work address stays custom fields named with its section (`Street (Work address)`) |
  | LastPass | `Address` notes |
  | Dashlane | personal info rows: where the export names one person, an identity at each of their addresses with their name, birthday and first email, phone and company (the rest as fields on the first); where it names several, an identity per name and per address, and the emails, phones, companies and websites stay notes with a warning |
  | NordPass | `identity` rows: the full name split into first and last, the two address lines as the street, custom fields kept as fields |
  | mSecure | records with the Identity template's field types in its order, the same in every language, read by position; dates are MM/DD/YYYY |
  | KeePass (XML, `.kdbx`) | an entry with no sign-in and two or more of the names Bramble exports an identity's details under; one with a passkey stays a login |
  | Credential exchange | an item with a `person-name` or `address` credential; a passport, licence or identity document beside it as fields, its number hidden |

  Identity documents on their own (a passport item, a driving licence) stay notes in every format.
  With the flag off, every importer makes notes as before.
- **Duplicates.** An identity with the same full name, email, first street line and postal code as
  one already in the vault is held back for the person to confirm, as a card with the same number is
  ([encrypted-import.md](encrypted-import.md)).
- **CXF**: in from `person-name` and `address` credentials, and out as those two, with email,
  birthday and custom fields as custom fields.
- **KDBX**: one entry, each detail a string field ("First name", "Street" and so on), the street's
  lines joined by newlines. It comes back an identity (see the table above).
- **`.bramble`**: as it is.

## Android (phase 3)

`StructureParser.kt` learns the slots from the same lexicon file. A Chromium-based browser hands a
page's `autocomplete` token over as the field's autofill hint, as it does `one-time-code`
([field-detection.md](field-detection.md)), and Android's own hints (`name`, `postalAddress`,
`postalCode`, `phone`, `emailAddress`, and AndroidX's `personGivenName`,
`postalAddressStreetAddress` and the rest) count as tokens. Each identity becomes one dataset that
fills every identity field in the request: text values, and list values by option index for
dropdowns. The existing unlock activity covers a locked vault.

The section and gate rules and the phone forms are ported to Kotlin, and one file of test vectors (a
field's signals and the slot it should get) runs in both vitest and JUnit, so the two classifiers
can't drift the way the login heuristics have. Cards could come along, since the same parser work
reaches them; that is a separate decision.

## iOS (phase 4)

iOS gives other apps no address or card suggestions. Since iOS 18 a credential provider can declare
`ProvidesTextToInsert`: long-press any field, choose AutoFill, then Passwords, and the provider's
`prepareInterfaceForUserChoosingTextToInsert()` shows its own list, where
`completeRequest(withTextToInsert:)` inserts one value. Bramble's AutoFill extension lists
identities, then an identity's values, and one tap inserts one. Identities ride the provider's
mirror, encrypted under the vault key like everything else in it. One value per field is how iOS
designed it, not a gap to close.

## Approaches considered

- **Entry type.** A new type (chosen), against notes with conventionally named custom fields filled
  by the existing custom-field matcher. That matcher reads the person's own labels, so none of the
  token, section and value work above could reach it, and every import and every person would name
  things differently.
- **Shape.** Nested `person` and `address` (chosen), against flat fields grouped in `GROUPS`, which
  changes the combine rules and needs a protocol version bump.
- **Phone.** A table inside Bramble (chosen), against a phone metadata library. The table covers
  what forms ask for, adds no dependency, and keeps the swap local if it falls short.
- **Rollout.** A guard release and a wait (chosen), against a roster capability.
- **Detection.** A lexicon of Bramble's own measured against Chromium's corpus (chosen), against
  porting Chromium's regular expressions whole. The corpus is the yardstick; a term is borrowed
  where a failing row shows a gap, with attribution in the lexicon file.

## Left to the builder

- Lexicon terms beyond the examples above, and when to stop adding them: the corpus score and the
  fixtures decide.
- The module layout under `content/`, provided the content script stays one flat bundle
  (`grep -c chunks dist/content-script.js` stays 0).
- How the detail view lays out an address for each country.
- Which countries get region lists after Canada, the United States and Australia.

## Phases

0. **The guard.** Ships alone, in the next release.
1. **The entry type**, behind the flag: data, schema, editor, detail, list row, search, filter, copy,
   archive, import, export (CXF, KDBX), duplicates, and the help article (release gated).
2. **Extension detection, fill and menu**, with the corpus and fixtures and the browser's address
   autofill switch.
3. **Android.**
4. **iOS text insertion.**

The flag flips after phase 2, once the guard has been out for four weeks on every target.
