# Short pairing code (design)

Status (2026-12-09): **built, on main, unreleased.** The full code crosses sealed with ML-KEM-768 as
well as Noise, so a recording broken later by a quantum computer doesn't open it (Phase 1 of
[post-quantum.md](post-quantum.md)).
Tested in unit tests, against the real WASM, and end to end with two browsers over a local relay.
Owed by hand on devices: a Mac to a Linux laptop on the hosted relay, a phone inviting a laptop, a
self-hosted relay (the code ends in `@ host`), and the Argon2 wait on a phone inviter.

Assumes the reader knows "Pairing code" in [p2p-sync.md](p2p-sync.md) and the CPace password exchange in
[p2p-sync-revocation-hardening.md](p2p-sync-revocation-hardening.md#pairing-proves-the-password-2026-11-27).

A new computer joins a vault by typing a 16-digit code from the device that has it, instead of
carrying the ~300-character pairing code across. The short code only fetches the full code over a
channel that CPace has checked. Enrollment from there on is unchanged.

## The problem

A phone scans the QR. A computer can't: `cameraScan` is mobile-only (`packages/core/src/flags.ts`).
So a computer joining pastes the full code, base64 JSON of the group key, the inviter's key, the
one-time PSK and the relay (`packages/core/src/sync/enrollment.ts`). Laptop to laptop, or phone to
laptop, that code has to travel through something. The help article
([sync-two-computers.mdx](../website/src/content/docs/sync-two-computers.mdx)) tells people to use
Universal Clipboard or "a note to yourself in an end-to-end encrypted messenger".

That is a security problem as well as a chore. The code is worth the vault while its invite is live
(GHSA-x4f5), and it also carries the group key, which never rotates and is in every code ever made.
Each trip through a chat app or a cloud clipboard leaves both behind in someone else's history.

## What the user sees

On the device that has the vault, **Add a device** is a dialog with two tabs, **Phone** and
**Computer**, each three steps (`AddDevice.tsx`, since 2026-12-29). It opens on the kind of device
people mostly add from there: Computer in the phone apps, Phone everywhere else.

```
[ Phone ] [ Computer ]
1  Open Bramble on the other computer and choose Add a vault -> Join a device
2  Type this code
   4821-0937-5562-1847
3  Enter your master password there
Expires in 2:41                      Need help?
```

The Phone tab's step 2 is **Scan this code**: a QR that holds the short code, not the full one.
**Need help?** opens inside the dialog, with the short code to type for a phone that can't scan, where
Add a vault is once a vault is open, and **Copy full code** for a computer on an older version.

On the new device, the **Pairing code** field takes either the short code or the full one.
Spaces and dashes don't matter. After **Join vault** both screens show the symbols, and the steps
give way to **Does the other device show these?**, with **No, reject** and **Yes, approve**. Approve
does nothing for its first 0.6 s (`APPROVE_AFTER_MS`): the question can appear under a tap that was on
its way to something else.

### The QR

A short code is always 25 squares across at the QR's strongest repair level (H), against about 65
for the full code, so it scans at 148 px. The Bramble logo covers the middle 7 by 7 squares. That
is within what level H repairs whatever the digits are: `clients/mobile/src/pairing-qr.test.tsx` reads
random codes with those squares painted over, by the decoder the Android app scans with, and with 11
covered it fails. A code that names a relay after `@` is longer, so it has no logo.

A device on a self-hosted relay adds the relay after the digits:

```
4821-0937-5562-1847 @ relay.example.org
```

## The code

16 digits, shown in four groups of four:

| Digits | Role | Secret |
| --- | --- | --- |
| 1-4 | Room number: picks the relay room the two devices meet in | No. The relay sees it |
| 5-15 | The secret, about 36.5 bits | Yes. Never sent, never hashed into anything sent |
| 16 | Damm check digit over digits 1-15 | Part of the code, never sent |

Digits rather than words: they type the same on every keyboard and in every language, and need
no word list translated into six locales. The check digit catches every single wrong digit and
every swap of two neighbours on the joining device, before a try is spent. It tells someone
without the code nothing.

**The relay suffix.** Present only when the inviter's relay is not `DEFAULT_RELAY`
(`packages/core/src/sync/transport/relay-url.ts`). Shown as the bare host for `wss://host` with no
path, otherwise as the full URL (the e2e relay is `ws://127.0.0.1:<port>`). The joiner reads a bare
host as `wss://host` and checks it with `isRelayUrl`. The suffix isn't secret and isn't
authenticated, and doesn't need to be: the relay is untrusted by design. A wrong or hostile relay
is in the same position as any relay operator (one guess, below). A typo in it finds an empty room
and spends nothing, because the inviter never sees the attempt.

## How it works

The short code is a courier for the full code. Nothing about enrollment changes after it.

1. **Inviter.** `inviteDevice` builds the full code as today, then mints a room number and secret
   and hands all three to the host with the invite. The host joins the short-code room next to the
   enrollment room.
2. **Joiner.** Parses the code, checks the check digit, and joins the same room on the default
   relay or the suffix's.
3. **Meeting.** The room key is `SHA-256("bramble/short-code/room/v1" || room number)`, under the
   room label `bramble/short-code/v2`. The room key is public, so signalling in this room is
   readable by anyone who knows the number, which is why the room is **relay-only** (below).
4. **Noise.** The joiner opens XXpsk3 with the existing `handshake_enroll_initiator`, the inviter
   answers with `handshake_enroll_responder`. Both use **throwaway static keys** from
   `handshake_generate_keypair`, never the device's sync key, and a public PSK,
   `SHA-256("bramble/short-code/noise/v1" || room number)`, used only to reuse the existing exports.
   This session authenticates nothing by itself.
5. **CPace.** Both run the existing `pairing_pake_start` / `pairing_pake_finish` /
   `pairing_pake_verify` (`packages/core-rust/src/pake.rs`) on that session, with the 11 secret
   digits as the password and the first 16 bytes of
   `SHA-256("bramble/short-code/salt/v1" || room number)` as the salt. Its session id is the Noise
   handshake hash and both throwaway keys go into its channel identifier, so a verified tag means
   the peer on **this** session knows the secret.
6. **Order.** Joiner makes a one-time ML-KEM-768 key pair on the session
   (`short_code_kem_keypair`) and sends its CPace message with the encapsulation key:
   `{ kind: "bramble/short-code/pake", message, kem }`. The inviter seals the full code to that key
   (`short_code_kem_seal`) before running CPace, so a key the seal refuses costs no Argon2 and no
   try, and answers with its message and its tag. The joiner checks that tag and stops on a
   mismatch. Otherwise it sends its own tag. The inviter checks it, and only then sends the sealed
   code, `{ kind: "bramble/short-code/code", kem, sealed }`, inside the Noise session. The joiner
   opens it (`short_code_kem_open`), answers with a sealed receipt, and both close the session. A joiner whose check fails sends a
   mismatch notice and closes, so the inviter counts the try at once. Closing straight after the
   last frame relies on the mesh's `stop()` letting frames still being sealed reach the relay;
   before it did, both the notice and the receipt were lost on the relay transport.
7. **Then as today.** The joiner calls `startJoin` with the full code: pinned inviter key,
   XXpsk3 with the invite's PSK, the master-password exchange, the symbols, Approve.

Every export above but the seal already existed on all three hosts (WASM in the extension and the
desktop webview, uniffi on iOS and Android, the desktop's `sync_crypto`). The seal is
`packages/core-rust/src/short_code_kem.rs`, keyed by the Noise session like CPace: its key is
HKDF-SHA256 of the ML-KEM shared secret, salted with the handshake hash, so a seal made on another
session doesn't open, and the decapsulation key never leaves the core.
`pairing_pake_start` stretches the password with Argon2 first, which a short-code PAKE doesn't
need. It costs the inviter about the same as the password exchange already does, and is accepted
so as not to touch the core.

### Relay-only

The short-code room never opens WebRTC. A new `relayOnly` mesh option, the mirror of
`webrtcOnly`, makes the hello advertise no WebRTC, takes the relay-forward branch for every peer,
drops offers, answers and candidates, and skips the ICE fetch. Anyone who knows a room number can
read that room's signalling, so WebRTC there would hand IP candidates to strangers. The courier
moves a few hundred bytes, so the relay path costs nothing noticeable.

### Limits

- **Wrong tries.** A try counts from the moment the inviter starts CPace on a peer's message: the
  answer's tag lets the peer test its guess, and the Argon2 in front of it is the inviter's cost.
  It is uncounted only by a joiner tag that verifies. So a CPace message the inviter can't use, a
  failed tag, an explicit mismatch notice and a peer that goes quiet or leaves after its message
  all count. Each raises `short-code-wrong-try` ("A wrong code was entered on another device"),
  shown under the code without spending it, so a typo can be fixed by typing again. At **5** the
  host leaves the short-code room and raises `short-code-withdrawn`. The screen then puts the full
  code in its place, as a large QR and as text to paste, and says why. The full code stays valid
  until the invite ends.
- **One at a time.** The inviter runs one CPace exchange at a time, so a crowd in the room can't
  stack Argon2 runs on it. Others wait their turn, for up to 30 s, rather than being refused, so a
  second device arriving mid-exchange isn't failed. A peer joins that line only once its Noise
  handshake is done, so one that never speaks doesn't hold it up.
- **At most 4 peers at once.** Counted from the moment a peer shows up; any more are closed
  straight away. Hellos from many throwaway keys would otherwise each open a Noise session and
  crowd out the host's handshakes for enrollment and sync.
- **Bounded.** Each exchange has a deadline (30 s, covering the Argon2 on both sides). A peer that
  stalls before its CPace message is dropped and not counted; one that stalls after it is counted
  (above).
- **Lifetime.** The short code lives inside the invite: claimed, expired, rejected or closed, the
  room is left with it. A successful courier exchange spends the short code too. Once it is spent,
  or when its room can't open, the host raises `short-code-ended`, which says whether a device
  `claimed` it. Claimed, the screen says **Connecting to your other device…** until the symbols are
  up, and shows the full code if that device fails or hasn't arrived 20 s later. Not claimed, it
  shows the full code at once.
- **Joiner.** Tries up to 4 peers in the room at once, keeps the first whose tag checks out and
  closes the rest. It waits up to 60 s for the inviter's answer, longer than one inviter-side
  exchange, since the inviter may be serving another device first. It gives up after that with
  "Couldn't reach your other device. Check the code, including anything after @, and that Add a
  device is still open there." So does a failure on the joining device's own host. A failed tag
  from every peer reads "That code didn't work. Check it and try again."

Two inviters that drew the same room number don't disturb each other: both wait as Noise
responders, and neither counts a peer that never speaks. A joiner arriving in that room tries
both, and the stranger's invite counts one wrong try, well short of the cap.

## Security

Rules the build must keep:

1. **The secret digits go into CPace and nowhere else.** No room id, PSK, hash, MAC or encryption
   key is ever derived from them. Hashing a short code into something sent is how the browser
   link's code became crackable offline ([pairing-hardening.md](pairing-hardening.md), item 4).
2. **The full code leaves the inviter only on a session whose CPace tag verified,** sealed to the
   ML-KEM key the joiner sent on that session.
3. **Throwaway keys.** The courier session never uses a device's sync key, so a room squatter
   learns nothing that lasts (compare item 3 in [pairing-hardening.md](pairing-hardening.md)).
4. **Relay-only,** so a room squatter sees no IP addresses.
5. **Capped wrong tries per invite, one exchange at a time,** with a try counted from the
   inviter's CPace run, not from a failed confirmation. Counting only failed confirmations would let a
   guesser check the answer's tag and hang up, uncounted, as often as it liked.

| Who | What they get |
| --- | --- |
| The relay operator, or anyone on the network, without the code | One guess per exchange, 5 per invite: about 5 in 10^11. Nothing to test offline |
| Someone who reads the short code while the invite is live | What reading the full code gives today: still stopped by the master-password exchange, the symbols and Approve |
| Someone squatting room numbers | Can use up an invite's tries (denial of service), can't get in. The same class as a relay refusing service |
| Someone who finds the code in a chat later | Nothing: it died with its invite |
| Someone who records the exchange and breaks X25519 later, with a quantum computer | Not the full code, which crossed sealed with ML-KEM-768. At most the secret digits, which died with the invite |
| A fake inviter in the room | One guess per joiner attempt, and the full code it would need to hand over is its own, which fails the master-password exchange |

What gets better, beyond typing: the group key and the invite PSK stop appearing on screens, in
clipboards and in chat histories. They travel only inside a CPace-checked session.

**Residual.** Sixteen digits are easier to read off a screen from across a room than a 300-character
blob, so a live short code is easier to steal by sight. What it buys is exactly a live full code,
and the gates behind that one are unchanged. The copy keeps "Keep it private while it's on
screen".

## Approaches considered

- **Short code + CPace as a courier (chosen).** Works laptop to laptop, phone to laptop and laptop
  to phone with no camera and no third app, and leaves the audited enrollment untouched.
- **Short code + CPace in place of the invite PSK.** Shorter path, but rewrites the enrollment
  handshake, the SAS inputs and the version-skew table that GHSA-x4f5 settled.
- **A short code hashed into the PSK.** Rejected: offline-crackable from one transcript, the hole
  item 4 of [pairing-hardening.md](pairing-hardening.md) describes.
- **Webcam QR scan on computers.** No protocol change, but means holding one laptop up to another's
  camera, and many desktops have none. Still cheap to add later (`cameraScan` on desktop).
- **The new computer shows a QR and a phone scans it.** The strongest (nothing secret on screen),
  but needs a paired phone and reverses who starts. A follow-up, not laptop to laptop.
- **Find each other on the local network and compare symbols only.** Rejected: drops the code, and
  [p2p-sync.md](p2p-sync.md) says the symbols don't protect someone who taps Approve without
  looking. The extension can't discover devices on the network either.
- **Hosted relay as the meeting place for self-hosters.** Rejected: tells the hosted relay about
  pairings by people who chose not to use it. The suffix does the job.

## Compatibility

| | old inviter | new inviter |
| --- | --- | --- |
| **old joiner** | unchanged | the short code isn't understood, scanned or typed ("That isn't a Bramble pairing code."): paste the full code, from **Copy full code** under **Need help?** on the Computer tab |
| **new joiner** | no short code shown: paste the full code as today | short code |

Old here is a joiner from before 2026-12-08 (iOS 1.34, Android 0.39). The QR held the full code until
2026-12-29, so such a phone could still scan it; now it pastes.

The full code and the enrollment protocol are untouched, so there is no downgrade to
worry about: the short code only ever leads to the path every client already runs. The courier
protocol is versioned by its room label and domain strings. A change bumps them, and an old joiner
then finds an empty room and times out with the message above. The ML-KEM seal bumped the room
label to `/v2`, so a beta from before it and a build with it don't meet.

## Where it changes

| Area | Change |
| --- | --- |
| `packages/core/src/sync/short-code.ts` (new) | Mint, format, parse (separators, suffix), Damm digit, room key, public PSK, salt |
| `packages/core/src/sync/transport/short-code-courier.ts` (new) | `serveShortCode` (inviter) and `claimShortCode` (joiner) over a relay-only mesh session |
| `transport/mesh.ts`, `transport/peer-session.ts` | `relayOnly` |
| `transport/enroll-host.ts` | Inviter takes an optional `shortCode` and runs the courier for the invite's lifetime |
| `adapters/shell.ts` and the three hosts | `shortCode` passed through `startEnrollInvite`; new `claimShortCode`. Extension: a new `SYNC_*` message to the offscreen (Chrome) or event page (Firefox); desktop `sync/transport.ts`; mobile `sync/sync-manager.ts` |
| `hooks/useSyncEnrollment.ts`, `hooks/useVault.tsx` | `inviteDevice` returns `{ code, shortCode }`; `startJoin` resolves a short code before `decodePairingCode` |
| `SyncConnectSection.tsx`, `AddDevice.tsx`, `JoinCard.tsx` | The dialog's steps and symbols, full code under Need help?; the join field's copy; `short-code-wrong-try`, `short-code-withdrawn` and `short-code-ended` events |
| Help center | `add-a-device`, `sync-two-computers`, `pairing-code-safety`, `device-wont-join`, `self-host-nostr-relay`, gated on the release with `<Since>` |
| [p2p-sync.md](p2p-sync.md) | A pointer from "Pairing code" to this doc |

## Testing

- Unit: format and parse round trips, separators, suffix forms, every single-digit error and
  neighbour swap caught by the check digit; the courier over in-memory channels (right code, wrong
  code, a peer that leaves after the answer, cap, one at a time, a joiner waiting its turn, at
  most 4 peers, stall, two inviters in one room,
  rule 1 checked by asserting no sent frame contains or depends on the secret, the full code
  checked the same way against everything the inviter hands its Noise session, a frame without a
  key, a key the seal refuses, a seal that doesn't open); the courier again with the real WASM
  core, as `enroll-pin.integration.test.ts` does for enrollment. The seal's own tests are in
  `short_code_kem.rs`.
- Mesh: a `relayOnly` session sends no offer, answer or candidate and makes no ICE request.
- e2e (sync suite, local relay, so the suffix path runs): two extension peers pair by short code; a
  wrong code then the right one; five wrong codes withdraw the short code and the full one still
  works. `scan-logo-code.spec.ts` reads the logo QR off the screen and pairs two phone apps with it.
- By hand: a Mac and a Linux laptop on the hosted relay, phone to laptop, and a self-hosted relay.

## Left to the builder

- The exact copy, kept short.
- If the Argon2 inside `pairing_pake_start` makes the phone-as-inviter case slow, a `_raw` variant
  that skips it needs a new export in every binding. Measure first.
