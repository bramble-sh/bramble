# Volunteer attestation

Status: built, and running since 2026-12-25: [bramble-sh/bramble-attest](https://github.com/bramble-sh/bramble-attest), bramble-infra's role `attest` on app1, the log at https://bramble.sh/attest/log.jsonl, and the box on bramble.sh/transparency.

## Why

The privacy page lists what Bramble collects. The hourly public check (hosted-service-transparency.md)
holds what our server says it runs against a public deploy log, and that doc names its own gap: "The
server reports its own build. A server that lied about what it runs would pass." This closes as much
of that gap as software can, for one claim: **we collect nothing the privacy page doesn't mention.**

A few volunteers the owner picks get their own SSH user on app1. Each runs `python bramble_attest.py`
from a small public repo, by hand or from cron. The script reads a fixed report of facts from app1,
checks them on the volunteer's own machine against GitHub and against each promise on the privacy
page, signs the result with the volunteer's key, and records it three times: in a public Sigsum log,
in a public append-only log served by app1, and in a log on the volunteer's machine.

Designing it already paid off: counting address-like strings in app1's logs (the "no request logs"
check below) found coturn writing peers' addresses into its container log, and the same look found
its peer rules refusing every IPv4 relay. Both were fixed on 2026-12-24 (bramble-infra c417225).

## What it can and can't prove

It runs on a server whose root is ours, so every answer it gets comes from our kernel. It catches
drift, mistakes and anything collecting that shouldn't be: a log switched on, an extra container, a
deploy that didn't come from GitHub, a new column. It can't rule out a deliberate lie by root (a
kernel built to answer these checks falsely). Faking it would be an active, ongoing deception, not a
slip. The public wording says exactly that. Real proof needs a confidential VM (AMD SEV-SNP or Intel
TDX) whose CPU-signed measurement covers a sealed image; IONOS (Frankfurt) offers it, about €83 a
month for 2 cores and 4 GB in December 2026, too much for now. Nothing here should get in the way of
that later: the volunteers, keys and logs stay, and the report becomes an attestation report.

## Goals

- Each privacy-page promise about the hosted mailbox and relay, and about app1 as a whole, has a
  check, and each check says what evidence it used.
- A volunteer needs only Python 3 (standard library), OpenSSH and the `openssl` command, which
  macOS and Linux ship.
- Results, passes and failures alike, are public, signed by the volunteer, and can't be removed by
  us without it showing.

## Non-goals

- Proof against a dishonest root (that's the confidential-VM step).
- Attesting billing and the admin (their source is a private repo) or site-fns (not yet built and
  recorded by `server-deploy.yml`) in the first version: they're listed and covered by the host-wide
  checks, and site-fns can be attested once its deploys go through `server-deploy.yml`.
- Windows (it may work; it isn't tested).

## Anti-goals

- **The check collecting data itself.** Volunteers never see users' data: no message contents, no
  account numbers, no addresses, no log lines. The report carries configuration, column names, digests,
  counts and dates. Logs are counted, never read out.
- **A shell on app1.** Docker access is root, and a general shell could read users' data. The
  volunteer's SSH user can run the fixed report and append to the log, nothing else.
- **A public map of the server.** What's published forever is verdicts and fingerprints, not the
  facts themselves (below).

## How it works

### The repo, `bramble-attest` (public)

- `bramble_attest.py`: one file, Python 3.9+, standard library only. Runs `ssh` and `openssl` as
  subprocesses and talks to the volunteer's SSH agent over `SSH_AUTH_SOCK` to sign.
- `app1_host_keys`: app1's SSH host keys, pinned (`UserKnownHostsFile` with it,
  `StrictHostKeyChecking=yes`).
- `volunteers.json`: each volunteer's public key, their SSH user, and an optional display name (each
  volunteer decides whether to be named).
- `expected.json`: the containers and host processes app1 should run, and each container's source
  (a GitHub-attested build, a pinned upstream image, or "source not public").
- `checks.md`: each check, the privacy-page sentence it backs, and what would make it fail.

Configuration, environment variables:

- `BRAMBLE_ATTEST_USER`: their SSH user on app1.
- `BRAMBLE_ATTEST_KEY`: their public key file: the key they log in with and the one that signs. It
  must be Ed25519 (Sigsum's only key type) and in an SSH agent (theirs, or their password
  manager's).
- `BRAMBLE_ATTEST_TOKEN`: the Sigsum submit token, given to them privately with their access.

### The volunteer's SSH user on app1

- One Unix user per volunteer, `attest-<name>`, made by an Ansible role from a group_vars list (the
  same list as `volunteers.json`). sshd allows `attest-*` from anywhere (the admin user stays
  tunnel-only), by key only.
- Each key is `restrict,command="/usr/local/bin/bramble-attest-serve"`, like the deploy user's.
  `bramble-attest-serve` reads `SSH_ORIGINAL_COMMAND` and accepts exactly two requests:
  - `report <challenge>`: runs `sudo /usr/local/bin/bramble-attest-facts <challenge>` (the sudoers
    rule allows that program and nothing else) and prints its JSON. The challenge is 32 random
    bytes, hex.
  - `append`: reads one signed entry from stdin, checks its signature against the volunteer's
    registered key, and appends it to the public log (below).
- sshd logs each login with the volunteer's address, as it does for any login; volunteers are told.

### The report (`bramble-attest-facts`, root, read-only)

Facts, never data:

| Fact | Backs |
|---|---|
| For every container: name, image repo digest, image ID, state, `docker diff` paths, volumes, log driver | the published code runs, nothing else runs |
| For every container's log and for the system journal: how many lines, and how many hold an address-like string or an HTTP request line (counts, never the lines); the journal's are split by unit, so `ssh.service`'s internet scanners show as such | "no request logs", no addresses kept |
| Caddy's running config, reduced to its `logging` section and each site's hosts and upstreams (no headers: they carry the WireGuard header secret) | "no request logs" |
| The Docker daemon's log settings, journald's storage settings, any `*access*.log` under `/var/log` and `/srv` | "no request logs" |
| The mailbox database's tables and their column names, no rows | no address or other undeclared field is stored |
| How many messages and attachments are more than a day past their expiry, and whether every message is under 365 days old | delivered changes are deleted, 365 days at most |
| restic's snapshot dates | encrypted backups kept 14 days at most |
| Every program running 5 minutes or more: executable path and its container or systemd unit, no arguments | nothing else collects |
| The nftables ruleset, with each set the traffic fills (the flood limits') reduced to how many it holds | no packet copying (`dup`, `tee`, `log`) |
| The certificates Caddy holds for mailbox.bramble.sh and relay.bramble.sh, and a signature over the volunteer's challenge with each one's private key | the machine answering those names is this one |
| app1's time, kernel version and uptime | context |

### What the script checks, on the volunteer's machine

1. **The same machine**: fetches the certificate mailbox.bramble.sh and relay.bramble.sh serve
   publicly, and verifies the report's challenge signature against it with `openssl`. Only a
   machine holding that certificate's key can sign, so the SSH host they reached (pinned host key)
   is the one serving those names. If the names are behind the emergency Cloudflare proxy, the
   public certificate is Cloudflare's: "could not check", not "fail".
2. **The published code**: for the mailbox and the relay, what `/version` says publicly is the
   newest deploy on the `deploys` branch, by `server-deploy.yml` from `main`; GitHub's attestation
   record for that digest names that workflow and commit (read from GitHub's API; if `gh` is
   installed, `gh attestation verify` too); the running container's repo digest is that digest and
   its image ID is that digest too (Docker's containerd image store names an image by the digest it
   was pulled by); `docker diff` shows nothing outside the volumes and the folders Docker makes for them.
3. **Nothing else runs**: every container, and every host program running 5 minutes or more (with its
   systemd unit), is in `expected.json`.
4. **Each privacy promise**, from the report, per `checks.md`. Containers' logs must have no
   address-like string.
5. **The result**, each check with one of three verdicts: pass, fail, or could not check (with the
   reason: a deploy in progress, the emergency proxy, app1 unreachable).

The script checks what GitHub's and Sigsum's APIs answer over TLS; it doesn't re-verify Sigstore's
or Sigsum's cryptography itself (the standard library has no Ed25519 or ECDSA). Public monitors do
that: Bramble's daily Sigsum monitor already, and anyone's.

### What's published, and where

Each result, as published: the time, the volunteer's key, the script's own commit, the report's
checksum, and for each check its verdict and a fingerprint (SHA-256) of the facts it used, plus the
facts that are safe to show: image digests, certificate fingerprints, any undeclared column, counts
and booleans. Processes, firewall rules, Caddy's hosts and the kernel version stay out of it. The full
report stays on the volunteer's machine with the result, so they can publish it, or what a failure
rests on, if they choose.

- **Sigsum**: the leaf is `sha256(sha256(result))`, signed with the volunteer's key through their
  agent, submitted to one log in the `sigsum-generic-2025-1` policy (the one Bramble's releases
  use) with the submit token; the script keeps the inclusion proof. The token's rate-limit key is
  Bramble's, registered as `_sigsum_v1.attest.bramble.sh` and separate from the release one, so a
  leaked token is replaced without touching anything else.
- **app1's public log**: `append` stores the signed result in `/srv/www/attest/log.jsonl` (append-only
  file attribute); Caddy serves it at `https://bramble.sh/attest/log.jsonl`. We can't forge an
  entry (it's signed) or drop one unseen (its checksum is in Sigsum).
- **The volunteer's machine**: `~/.bramble-attest/log.jsonl`: each published result with its full
  report and inclusion proof.
- **A public check** (a GitHub workflow, daily): every Sigsum leaf signed by a key in
  `volunteers.json` has its entry in app1's log, and every entry there verifies. The transparency
  page shows each volunteer's latest result.

## Constraints

- The checks back the privacy page as it reads from 2026-12-24 (bramble-main 4f00a7480); a change to
  the page changes `checks.md` in the same step.
- The privacy page and the transparency page gain a paragraph each; the owner approves the wording.
- The report must stay cheap: seconds, nothing written on app1 but the log line.
- The script needs nothing installed but Python, OpenSSH and `openssl`.

## Approaches considered

- **On app1 as it is, a fixed report (chosen).** Cheap, soon; good-faith evidence, not proof.
- **A shell for volunteers, bringing their own tools.** More independent of our code, but a shell
  can read users' data and Docker is root: ruled out by the anti-goals.
- **A confidential VM with a sealed image** (IONOS, VPSBG, the big clouds). Real proof, but €83 a
  month and a rebuild of both services as sealed images: later.

Published results: verdicts and fingerprints (chosen), over everything (anyone could recheck, but
it would be a dated map of the server) or verdicts alone (nothing to tie a verdict to its facts).

## Left to the builder

The report's exact JSON shape, how the script prints results, the format of `expected.json`, the
daily public check's home (bramble-main or the new repo), what counts as "address-like" (IPv4,
IPv6, excluding app1's own and private ranges), and how often a volunteer may submit before the
token's rate limit matters (daily by default).
