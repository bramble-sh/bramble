# Post-quantum protection in transit

Status (2026-12-10): **Phases 1 and 2 built**. Both ship together in the next release, the first
with the short pairing code (9c93d0eec).

Someone who records Bramble's traffic today and has a quantum computer later can break X25519, the
key agreement under every Noise handshake and every WebRTC DTLS session ("harvest now, decrypt
later"). Stored data is already safe from that ([cryptography.md](cryptography.md#post-quantum)).
This doc closes the places where something in transit has X25519 alone between a recording and a
secret.

## Where X25519 alone protects a secret

| Channel | What a recording gives a quantum attacker later | Fix |
|---|---|---|
| Short-code courier (unreleased) | The full pairing code. Its PSK then opens the recorded enrollment: the vault key, the group key and every entry | Phase 1 |
| Direct sync sessions (Noise KK inside DTLS) | The roster, entry ids and stamps, tombstones, file hashes and sizes, and synced settings, which include the email-alias provider's API key, a custom mailbox's token and the mailbox account number | Phase 2 |
| Group key rotation envelopes (designed, not built) | The new vault key and group key | Phase 3 |
| Synced password slots (designed, not built) | Each password's slot, to guess that password offline | Phase 3 |

Already safe:

- Pairing by QR code, or by typing or pasting the full code on the device itself: the PSK in the
  code never crosses the network.
- Relay-forwarded sync frames and all signalling: sealed under the group key.
- The mailbox: sealed under keys from the vault key, salted with the group key.
- Backups, exports and attachments: symmetric only.

Out of scope:

- **A full code carried by another service.** The help tells a computer on an older version to
  carry the full code by Universal Clipboard or an end-to-end encrypted messenger. That copy is as
  safe from a later quantum computer as the service's own crypto, which is mostly classical today.
  It goes away as older builds do, since current ones type the short code.
- **Authentication.** CPace, the Ed25519 roster and admission keys, BIP340 Nostr signatures and the
  Noise static keys. Forging any of them takes a quantum computer during the exchange, not a
  recording of it. Replacing them waits for post-quantum signatures and PAKEs to settle on every
  platform we ship.
- **TLS to Bramble's services and the DTLS under WebRTC.** The platform's. Sync content is sealed
  underneath both. The mailbox account number, a bearer credential that opens no content, rides
  TLS alone.
- **Local links** (the desktop app and the browser, the AutoFill extensions): nothing crosses a
  network.

## Goals

- A recording made today of any pairing, or of any sync session between two current builds, can't
  be decrypted later without a secret that never crossed the network under X25519 alone. Sessions
  with an older build stay as they are until it updates ([Phase 2](#while-older-builds-remain)).
- Nobody sees a new step, wait or screen.
- Old and new builds keep syncing with each other.

**Non-goals:** post-quantum authentication, and an attacker who has a quantum computer during the
exchange.

**Anti-goals:** a fallback to classical crypto that an attacker can choose (a downgrade), and a new
key handoff that seals with X25519 alone.

## Phase 1: the short-code courier

The courier's only secret is the full code. CPace's messages and tags are worthless once the invite
ends (3 minutes), and a short code is never reused.

### Approaches

- **A. ML-KEM-768 seals the full code inside the courier (chosen).** Contained in a protocol that
  hasn't shipped, and adds one primitive.
- **B. Mix ML-KEM into the courier's Noise session (rekey both directions).** The same protection,
  but it reaches into the session registry every pattern shares and needs snow's raw split keys,
  for a session whose only secret is one frame.
- **C. A hybrid KEM inside enrollment.** Changes a released handshake, with version skew, to fix a
  problem only the unreleased courier has. QR and full-code pairing are already safe.

### Design

1. **Joiner.** Makes an ML-KEM-768 key pair for this session and sends the encapsulation key with
   its CPace message: `{ kind: "bramble/short-code/pake", message, kem }`.
2. **Inviter.** Seals the full code to that key as soon as the frame arrives. Encapsulating checks
   the key as FIPS 203 requires (length and modulus), so a frame whose key fails is unusable and
   dropped before any Argon2, uncounted, like any malformed frame today. `sealed` is the full code
   under AES-256-GCM with key
   `K = HKDF-SHA256(salt = the courier session's handshake hash, ikm = ML-KEM shared secret,
   info = "bramble/short-code/seal/v1" || SHA-256(encapsulation key || ciphertext))`,
   a zero nonce (K seals one message) and no associated data.
3. **Sending.** Only once the joiner's tag verifies does the inviter send
   `{ kind: "bramble/short-code/code", kem, sealed }`, `kem` being the ML-KEM ciphertext.
4. **Opening.** The joiner decapsulates, derives K and opens. A frame that doesn't open reads as a
   wrong code, as a malformed code frame does today. A failure on the joiner's own host still reads
   as "Couldn't reach your other device".
5. **Result.** The full code crosses inside two layers: Noise (X25519) and the ML-KEM seal. Breaking
   either one leaves the other.

**State.** The decapsulation key stays in Rust under the session id, like CPace's state, and only
on a completed session. It is dropped after one open and when the session closes or is evicted, and
old ones are purged like CPace's. JS sees only the encapsulation key, the ciphertext and the sealed
bytes.

**Exports** (WASM, uniffi and the desktop's commands):

- `short_code_kem_keypair(session_id) -> encapsulation key (base64)`
- `short_code_kem_seal(session_id, ek_b64, plaintext) -> { kem, sealed }`
- `short_code_kem_open(session_id, kem_b64, sealed_b64) -> plaintext`

**Old builds.** The room label becomes `bramble/short-code/v2`. A build from before this change,
such as the internal beta AppImage, then never meets one after it, and both sides say "Couldn't
reach your other device" instead of a misleading wrong-code error.

**Cost.** The two frames grow by about 1.6 KB and 1.5 KB of base64, far below the 32 KiB Noise chunk
and the relay's 64 KiB cap. Key pair, seal and open each take about 0.4 ms in WASM and 0.25 ms
natively on an Apple Silicon Mac, nothing next to the Argon2 already in the exchange. The WASM grows
by about 25 KB gzipped (100 KB raw).

### Library and parameters

**libcrux-ml-kem** (Cryspen, Apache-2.0). Its portable code is formally verified, and it takes its
randomness as bytes, which our `getrandom` supplies on every target. We call its `portable` module
on every target: left to choose, it would pick NEON code on phones and Apple Silicon, which its
verification doesn't cover, and speed doesn't matter at one operation per pairing. RustCrypto's
`ml-kem` is the fallback if libcrux won't build for one of our targets: pure Rust and widely used,
but its README says it "has never been independently audited".

It is an optional dependency under the `wasm` and `native` features, like `snow`. So the scrub WASM
doesn't carry it, and the AutoFill extensions, which build with `ffi` and so `native`, carry it
unused as they carry `snow`. The version is pinned at 0.0.13.

**ML-KEM-768**, NIST category 3: the set in TLS's X25519MLKEM768, OpenSSH's mlkem768x25519 and
X-Wing. One set is compiled in, and Phase 3 uses the same one.

## Phase 2: sync sessions

### Approaches

- **A. Noise KKpsk2 with a PSK from the group key (chosen).** A pattern from the Noise spec that
  `snow` already supports: no extra bytes and no extra round trip. A recording then needs the group
  key, which only ever crosses inside enrollment (safe) and, once built, rotation envelopes (Phase
  3). That puts direct sessions where relay-forwarded frames already are.
- **B. A hybrid ML-KEM exchange in every session.** Also survives a leaked group key, but costs about
  2.3 KB and a round trip per session with the same version-skew work, and a leaked group key
  already opens every relay-forwarded frame.
- **C. Seal sync payloads under the group key inside KK, as relay frames are.** More paths to change
  (entries, files, settings, roster), and file bytes sealed twice.

### Design

- **The PSK** is HKDF-SHA256 of the group key with info `bramble/sync/kk-psk/v1`, from nostr.ts's
  `deriveSubkey`, beside the room id and signalling keys.
- **The handshake.** The KK start exports take an optional PSK. With one, the pattern is
  `Noise_KKpsk2_25519_ChaChaPoly_SHA256`. The desktop link passes none and is unchanged.
- **Agreeing on it.** Every payload a mesh publishes (hello, offer, answer, candidates, relayed data,
  away) carries `kk: 2`, the highest handshake this build speaks. The mesh remembers, per peer, the
  highest `kk` it has seen from that peer in this mesh session, and a replayed older payload can't
  lower it. Peer auth runs KKpsk2 with a peer at 2 or above, and plain KK with one that never sent
  the flag.
- **Why a relay can't downgrade it.** Payloads are signed by the peer's Nostr key and sealed under
  the group key, so a relay can drop them but can't change or forge them. That key is made fresh
  for each mesh session, so a payload replayed from an earlier session, even one from before an
  update, speaks for another key and can't lower this session's flag. A mesh hands a peer to sync
  only after a payload from that peer: a hello, an offer, or a relayed frame, and a direct session
  needs a fresh offer and answer signed with the session's key. So each side has seen the other's
  flag before peer auth starts. A side that is wrong fails the handshake,
  which is retried like any failed handshake. Nothing falls back.
- **No silent plain KK between current builds.** The PSK is a required option of peer auth, so no
  caller can forget it, and a peer at 2 or above with no PSK to hand is an error, not plain KK.
  Local links (the desktop app and the extension on one machine) have no mesh and no flag, so both
  ends run plain KK, as today: nothing crosses a network there.
- **Coverage.** Entry sync and file sync share peer auth, so both get it.

### While older builds remain

Older builds never send the flag and ignore it (checked against the last release of each app), so
sessions with them stay plain KK in both directions. Those sessions keep carrying what they carry
today, synced settings included, until the older device updates. Withholding the secret settings
from older peers wouldn't help: the older device sends its own copy back on every sync. The sync
log says when a session runs plain KK because the peer is older: "`<key>` runs an older version:
syncing without post-quantum protection". A later release can refuse plain KK once older builds
are gone; that isn't scheduled.

## Phase 3: key handoffs designed but not built

- **Group key rotation** ([group-key-rotation.md](group-key-rotation.md)). The envelopes ride the G1
  roster and mailbox, which the lost device keeps receiving, and each is sealed to a device key
  published in that same roster. Sealed with X25519 alone, a lost device (or whoever took it) with a
  quantum computer later would open them and undo the rotation. So envelopes use a hybrid of the
  device's X25519 key and an ML-KEM-768 key it publishes beside it. A device with no ML-KEM key gets
  no envelope and pairs again by hand, as every device does today.
- **Synced password slots** ([multiple-passwords.md](multiple-passwords.md)). Slots ride synced
  settings, which cross sync sessions as plain values, and older builds pass on keys they don't
  understand. So each slot's value crosses sealed under the vault key, which every member already
  holds. Neither a recording nor an older build passing it on then offers a password to guess, with
  or without Phase 2.

Both docs say so as of this one.

## Order

1. Phases 1 and 2 ship together, in the next release that includes 9c93d0eec.
2. Phase 1 is built and lands on main first. Phase 2's protection rests on the group key never
   crossing under X25519 alone, which a short-code pairing does until Phase 1 lands. A release cut
   in between still carries the short code safely.
3. The internal beta AppImage speaks v1 and stops meeting new builds, so a new beta build if testing
   goes on.
4. Phase 3 is the two design changes above, already made.

Nobody sees anything new in any phase, so no help article changes. Issue #293 asked for this; its
reply promised a look at the sync handshake, so it gets a comment once Phase 2 ships.

## Left to the builder

- Helper and test names, and the sync log's wording.
- How each export reports errors, as long as JS never sees a decapsulation key, a shared secret or K.
