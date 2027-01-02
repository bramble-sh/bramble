# Mailbox: subscribing in the iOS app

Status: built (billing, the mailbox Worker, the website and the iOS app), not launched. It waits on
the App Store Connect setup below, then a sandbox test on a device. Until App Store Connect offers
the plans, the iOS app shows none and nothing changes for its users.

The iOS app sells the hosted mailbox as an auto-renewing App Store subscription, through StoreKit.
Apple becomes a third way to pay, next to cards (Stripe) and crypto (BTCPay), and the account's
`paid_through` stays the only record of paid time. The rest of the mailbox, its accounts and the
payment wall are in [mailbox-service.md](mailbox-service.md), "Accounts and payments".

## Why

Today the iOS app shows no price and no way to buy (guideline 3.1.3(f)), so an iPhone user has to
find the website on their own. The owner wants them to subscribe from the app and stay subscribed
without thinking about it.

## What the owner decided

| Decision | When |
| --- | --- |
| An auto-renewing subscription, not one-off purchases | 2026-12-11 |
| StoreKit directly, no third-party subscription service | 2026-12-11 |
| The app creates the account number itself, then plugs it in | 2026-12-11 |
| iOS first ("set up StoreKit for iOS purchases") | 2026-12-14 |
| A subscription never moves between accounts; a second vault uses it by signing in with the same number | 2026-12-14 |

This reverses two rows of mailbox-service.md's decisions: "Purchases on the website only" and "no
app creates an account number". Those rows and its "Buying from the apps" section are rewritten when
this ships.

## Goals

- Subscribe from the Mailbox card in a few taps, with no website and no typed number.
- Apple never sees the account number, and billing's database alone can't be joined to Apple's
  records, the same wall cards have.
- A paid renewal is never lost. It is credited from the app, from Apple's notifications, and from
  a daily catch-up, and lands once.
- Pass App Review: price, period and renewal terms shown before buying, Terms of Use and privacy
  links, a way to restore, and account deletion in the app.

## Non-goals

- Android's in-app account creation and Stripe checkout (discussed 2026-12-11). It comes after
  this and reuses its account-first flow.
- One-off purchases, crypto or periods longer than a year on iOS.
- Free trials, introductory offers and offer codes (no free trial, mailbox-service.md).
- Family Sharing. An account number is shared by syncing a vault, not through Apple.
- Any link from iOS to the website's checkout, in any storefront.

## Anti-goals

- Someone charged with no account to show for it.
- One account renewed twice, by the App Store and by a card.
- The account number reaching Apple, or billing trusting a purchase without Apple's signature.

## Approaches

Considered on 2026-12-11:

1. **StoreKit 2 directly, Apple's signed notifications to billing.** Chosen. The iOS app already has
   its own Swift plugins (AppReview.swift uses StoreKit), and billing already credits time from two
   processors.
2. **A third-party subscription service.** It pays off across several stores, and Bramble has one,
   since Android ships outside Google Play. It would add another company holding purchase history.
3. **Non-renewing subscriptions.** They match the prepaid model with no lasting link between a
   payment and an account, but people would have to buy again each time. The owner chose
   auto-renewing.

## Plans and prices

- One subscription group, "Bramble mailbox", with two auto-renewing products at the same level:
  `app.bramble.mobile.mailbox.6months` and `app.bramble.mobile.mailbox.1year`. A year is Apple's
  longest period. Same level means switching between them takes effect at the next renewal.
- Prices are the owner's, set in App Store Connect near the website's $12 and $24 (USD). The app
  shows StoreKit's display price for the buyer's storefront, never a price of its own.
- Each paid transaction credits what the website sells for that many months: 184 days for 6 months,
  366 for a year (billing's `daysForMonths`). Days stack after any paid time already there, as a
  card purchase's do.
- Billing grace period off. Past its paid time the mailbox only collects, nothing waiting is lost,
  and a renewal that Apple recovers later credits when it lands.
- The owner enrols in Apple's Small Business Program (15% instead of 30%).

## The flow

What iOS shows on the Mailbox card before there's a subscription:

```
Subscribe
  6 months    $11.99    [Subscribe]
  1 year      $23.99    [Subscribe]
Renews automatically until you cancel. Terms of Use · Privacy Policy
Already have an account number? Sign in
Restore purchase
```

1. **Account first.** If the vault has no account number, the app solves billing's proof of work,
   asks billing for a new account, and saves the number in the vault's synced settings
   (`mailboxAccount`). The mailbox stays off. Creating it before paying means an app killed
   mid-purchase can never leave someone charged with no number; the server keeps only a hash, so
   a number lost there could not be recovered.
2. **Token.** The app asks billing for a purchase token for that number
   (`POST /v1/app-store/token`). Billing makes a random UUID, keeps an HMAC of it against the
   account, and returns it.
3. **Purchase.** StoreKit's sheet, with the token as `appAccountToken`. Apple carries the token on
   this transaction, every renewal and every notification.
4. **Credit.** The app sends the signed transaction to billing (`POST /v1/app-store/transactions`).
   Billing checks Apple's signature, finds the account from the token, credits the days and answers
   with the paid-through date. Only then does the app finish the transaction.
5. **On.** The app turns the mailbox on (`mailbox: hosted`), and the card shows the paid time and the
   account number with Show and Copy, as it does now.

Backed out at the sheet, the number stays saved and the next try reuses it. Killed after paying,
StoreKit hands the unfinished transaction back at the next launch and the app sends it then. A
purchase waiting for a parent's approval (Ask to Buy) shows as waiting, and arrives through
`Transaction.updates` once approved. Failing all of that, Apple's notification credits it.

Unlike Sign in, Subscribe and Restore work on a device that is in no sync group yet. App Review
tests on one iPhone and has to be able to reach the purchase, and paying before adding a second
device is reasonable. The card then says the mailbox turns on once another device is added, and it
does.

## Billing

### The link

A new table holds one row per token:

| Column | |
| --- | --- |
| `token_hash` | HMAC of the token under billing's key, the primary key |
| `account_id` | the account it pays for |
| `state` | `pending` until the first transaction, then `on`, `retrying` or `off` (renewal turned off at Apple, still paid until it ends) |
| `months` | 6 or 12, from the current product |
| `expires_at` | Apple's end of the current period |
| `created_at` | |

The token itself is never stored. Billing's database alone can't reach Apple's records, and Apple's
records alone can't reach an account. The row lives as long as the subscription: Apple's `EXPIRED`
deletes it, and the account is then back under the 120-day rule from its last payment. A `pending`
row with no transaction after 7 days goes (Ask to Buy can take a while).

While the row lives, Apple's subscription and the account stay linked through billing. That is the
same trade card auto-renew makes, and the privacy policy says so.

### Crediting a transaction

Each verified auto-renewing transaction is recorded as a card sale is (`recordSale`'s shape, keyed by
the account instead of a checkout reference):

- a purchase, kept 120 days, with `link` = HMAC of `app_store:` and Apple's transaction id, no
  sealed payment id (refunds are Apple's), and `renewal_start` for a renewal;
- a ledger row with method `app_store`, the storefront's country, the price and currency Apple
  reports, and tax 0;
- `credit(account, days, "sale:" + link)`.

The purchase link is unique and the credit runs once per op, so the app's post, Apple's notification
and the catch-up can all deliver the same transaction and it lands once.

A transaction whose token matches no row, or that has no token, is an orphan: a subscription
restarted from iOS Settings after it ended, or one still charging after its account was deleted.

- **Posted by the app**, it credits the account of the vault that posts it, and its token is linked
  there. The app only ever sees its own Apple Account's transactions, and an orphan has no other
  account to go to.
- **The app keeps it unfinished** while the vault has no account number, so StoreKit hands it back
  until one exists (Subscribe or Restore creates one).
- **From a notification or the catch-up**, billing can't know the account. It logs, with no ids,
  that one is waiting, and the app credits it the next time it runs.

### Apple's notifications

`POST /v1/webhooks/app-store`, version 2. Each is checked as a transaction is: the signature chain to
Apple's root, the bundle id, the app's id, and the environment.

| Notification | Billing |
| --- | --- |
| `SUBSCRIBED`, `DID_RENEW` | Credits the transaction; state `on` |
| `DID_CHANGE_RENEWAL_STATUS` | `off` when renewal is turned off, `on` when turned back on |
| `DID_CHANGE_RENEWAL_PREF` | The months of the next renewal |
| `DID_FAIL_TO_RENEW` | `retrying` (Apple retries; nothing to do here) |
| `EXPIRED` | Deletes the row; the apps see no renewal |
| `REFUND` | Takes back the unused days of that purchase, counted as a card refund's are, from the account the token points at now, and writes a refund to the ledger |
| `REFUND_REVERSED` | Gives those days back |
| `CONSUMPTION_REQUEST` | No answer: Apple is told nothing about use |
| anything else | Acknowledged and ignored |

### The daily catch-up

Apple retries a notification for about three days. The daily cron also asks the App Store Server
API for the last four days of notification history and runs each through the same handler. This
needs an In-App Purchase key from App Store Connect, kept as billing secrets.

### Sandbox purchases

App Review buys with sandbox accounts in the real build, and TestFlight uses the sandbox too, so
live billing has to accept sandbox transactions or review fails. On live billing a sandbox
transaction only credits: one day, and only to an account with no paid time left, so test purchases
can't stack into free time. It writes no purchase and no ledger row, leaves its token row `pending` (it goes after 7
days), and never touches renewal: no `setRenewal`, no `stopRenewal`. Apple sends sandbox
notifications to the sandbox Worker only, so live billing would never hear that one ended, and a
tester's real card auto-renew must not stop for a test purchase. The reviewer still sees the
subscription, because iOS reads its own subscription from StoreKit (below).

The sandbox billing Worker (`billing-sandbox.bramble.sh`) treats sandbox transactions as live
billing treats real ones, for testing. Neither accepts Xcode's local test transactions, which Apple
doesn't sign.

### One renewal per account

- An account's first App Store transaction turns card auto-renew off (`stopRenewal`), which deletes
  the saved card at Stripe. If a card renewal is already paid but not yet recorded (`paidIntent`),
  it waits for that to land first, so the payment isn't lost.
- The website's account page won't turn card auto-renew on while an App Store subscription is live.
  It shows "Renews through the App Store" instead of the switch.
- iOS hides Subscribe while card auto-renew is on. The account is already renewing.

### What the apps see

The account status's `renewal` gains `via: "card" | "app_store"`, `"card"` when absent so older
billing and mailbox Workers still parse. Billing keeps it current through the existing
`setRenewal` RPC: `on`, `retrying`, and null once renewal is turned off or the subscription ends.
Older apps ignore `via`. The website and the other platforms read it from there.

iOS reads its own subscription from StoreKit instead (`Transaction.currentEntitlements` and its
renewal info): whether it renews, Apple's renewal date for "Renews {date}", and whether Apple is
retrying. That is right in the sandbox too, and needs no round trip.

### Access from the app

Billing answers POSTs from the website's origin only, as a guard against other sites. The app's
requests leave through native HTTP with no `Origin` header, and a browser always sends one on a
cross-site POST, so billing lets a request without one through and the guard still holds. CORS
stays website-only. The proof of work and rate limits are unchanged.

## The iOS app

### The Mailbox card

| State | Shows |
| --- | --- |
| No account | Plans, terms line, Sign in, Restore purchase (above) |
| Account, no auto-renew | The paid time, then the plans |
| App Store renewal on | "Renews {date}", Manage subscription |
| Retrying | "The App Store couldn't renew it. Check your payment method.", Manage subscription |
| Renewal turned off at Apple | "Active until {date}", Manage subscription |
| Card auto-renew on | The paid time only, as today |

Manage subscription opens Apple's own sheet, which is where people cancel. "Terms of Use" links to
Apple's standard licence agreement and "Privacy Policy" to bramble.sh/privacy; neither is a
purchase link.

The App Store description ends with the same two links, after a line saying the mailbox is a
subscription. App Review wants the Terms link in every language, and `pnpm i18n:check` fails without
it.

The vault list's paid-time card, from 14 days out with no auto-renew, gains a Subscribe button that
opens the Mailbox card.

### Restore purchase

Apple requires a way to restore. Restore runs `AppStore.sync()`, then sends the current subscription's
transaction to billing, with this vault's number if it has one, and billing says where it belongs:

- **This vault's account.** Any credit that never landed lands now. "Your subscription is on this
  account."
- **Another account**, such as a second vault on the same Apple Account. "Your subscription pays for
  another account. Sign in with its number to use it here." The person copies the number from the
  vault that has it. One account already pays for several vaults' mailboxes and shares its 1 GB
  (mailbox-service.md). Billing names nothing about the other account, and a subscription never
  moves between accounts (owner, 2026-12-14).
- **No account** (an orphan, above): it credits this vault's account, creating one first if there's
  none, as for Subscribe.
- **No subscription:** "No subscription found for this Apple Account."

Subscribe takes the same path when the Apple Account already has a live subscription, since Apple
allows one per group per Apple Account.

A number that's lost can't be recovered, and neither can its subscription be moved. The person
cancels it in Manage subscription, and once it ends they can subscribe again for a new account.

### Deleting the account

Apple requires deletion in the app once the app creates accounts (5.1.1(v)). The Mailbox card gains
"Delete account" on every platform, from the same core component. On iOS it deletes in the app,
asking first as the website does; with an App Store subscription renewing it also says the App Store
keeps charging until it's cancelled, with Manage subscription. Elsewhere it opens the account page,
where buying is too, and the page says the same when the App Store renews the account. Billing
deletes the account's App Store rows with it.

### Native side

A Capacitor plugin beside AppReview.swift, `MailboxStore.swift`:

- the two products, with display price and period;
- purchase with a token, answering purchased (with the signed transaction), pending or cancelled;
- the current subscription's signed transaction and whether it renews;
- `AppStore.sync()`, Apple's manage sheet, and finishing a transaction;
- an event for each transaction from `Transaction.updates` and the unfinished ones at launch.

A new capability, `mailboxAppStore`, is on for iOS only. `mailboxPurchase` (the website links) stays
off there.

### As built

- **Billing** (private repo): `src/app-store.ts` (tokens, crediting, notifications, refunds, the
  catch-up), `src/apple-jws.ts` (Apple's signatures on WebCrypto, against Apple Root CA - G3 in
  `src/apple-root.ts`), `src/app-store-api.ts` (notification history), migration `0005_app_store`.
  Routes `/v1/app-store/token`, `/v1/app-store/transactions` and `/v1/webhooks/app-store`;
  `/v1/renewal` answers `appStore: true` while the App Store renews the account, and refuses card
  auto-renew then (`app_store_renews`).
- **Mailbox Worker**: `Renewal.via`, kept by `setRenewal`.
- **Website**: the account page says "Renews through the App Store" in place of the switch, offers
  no card renewal, and warns before deleting.
- **Apps**: `MailboxStore.swift` and `clients/mobile/src/mailbox-store.ts` (StoreKit), core's
  `sync/mailbox/app-store.ts` (the flow) and `sync/mailbox/billing.ts` (billing's calls), the
  Mailbox card's `MailboxAppStore.tsx`, `useAppStoreTransactions` on the vault list, and the
  paid-time card's Subscribe.

### New dependency

Core gains `altcha-lib`, which the website already uses and the lockfile already has, to solve
billing's proof of work in the app.

## Privacy

- **Apple** knows an Apple Account bought a Bramble mailbox subscription, and a random token. Never
  the account number.
- **Billing** keeps the token's HMAC against the account while the subscription lives, each
  purchase's link for 120 days, and a ledger with no account.
- The privacy policy gains an App Store paragraph, and the App Store privacy label is checked for
  purchase data.

## Tax

In App Store sales Apple sells to the customer and handles sales tax and VAT. Billing's ledger
records them with method `app_store`, the storefront's country, the customer's price and tax 0,
so the accountant can tell them apart. Confirm with the accountant, including how they meet the
EU and Canadian registrations.

## What the owner sets up

In App Store Connect:

1. The Paid Applications agreement, tax and banking.
2. The Small Business Program.
3. The subscription group and both products: prices, levels, review screenshot. Their names and
   descriptions, in every language, come from `fastlane/subscriptions/` with `fastlane subscriptions`.
4. Server notification URLs (version 2): Production `https://billing.bramble.sh/v1/webhooks/app-store`,
   Sandbox `https://billing-sandbox.bramble.sh/v1/webhooks/app-store`.
5. An In-App Purchase key for the catch-up: the `.p8`, its key id and the issuer id, put in as
   billing secrets.
6. A sandbox Apple Account for testing.

## Left to the builder

- Verifying Apple's signatures: Apple's Node library if it runs on Workers, otherwise a small
  verifier tested against Apple's sample payloads; and whether to check revocation online.
- Table, route and copy wording, through Lingui.
- The storefront's three-letter country code to the ledger's two letters.
- Splitting `recordSale` so both a checkout reference and an App Store token can feed it.

## Sources

- [App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/): 3.1.1, 3.1.2,
  3.1.3(b), 5.1.1(v)
- [Auto-renewable subscriptions](https://developer.apple.com/app-store/subscriptions/)
- [App Store Server Notifications](https://developer.apple.com/documentation/appstoreservernotifications)
- [App Store Server API](https://developer.apple.com/documentation/appstoreserverapi)
- [Testing in TestFlight](https://developer.apple.com/help/app-store-connect/test-a-beta-version/testing-subscriptions-and-in-app-purchases-in-testflight/)
- [Small Business Program](https://developer.apple.com/app-store/small-business-program/)
