# Hosted service transparency

The mailbox (`mailbox.bramble.sh`, `services/mailbox`) and the signalling relay (`relay.bramble.sh`,
`services/nostr-relay/node`) run on a server we rent. Each runs only images built from this
repository's `main` by one public workflow, which records every deploy. Every hour a public check
holds what each server runs against that record, and once a day it rebuilds it. When anything
differs, the check fails in public.

## What is at stake

The services are built to be distrusted. Changed code still could not read a vault, an entry or a
file, forge a message or add a device. What rests on trust is how each treats metadata.

- **The mailbox** (docs/mailbox-service.md, "Trust model") knows which mailboxes exist, the size
  and time of each message and which device collected what, and promises to store no IP address. A
  changed server could store more, keep it longer, or tie it to an account.
- **The relay** (docs/p2p-sync.md, docs/turn-credentials.md) forwards encrypted signalling between
  devices in a room whose id is derived from the vault's group key, and stores nothing of it. A
  TURN credential names its requester only by an HMAC of the address under a key made when the
  relay starts, and allowances are counted in memory, never written down. A changed server could
  keep the messages, or log which addresses meet in which room.

## How a deploy works

`.github/workflows/server-deploy.yml`, dispatched on `main` with `service=mailbox` or
`service=relay`:

1. waits for CI to pass on the commit (`release-tested.yml`, as every release does);
2. builds the image for amd64 with every timestamp set to the commit's, so the same commit always
   builds the same image;
3. after the `service-deploy` environment's approval: builds again (no cache), pushes the image to
   `ghcr.io/bramble-sh/<service>` by digest, attests its provenance (a GitHub attestation, so the
   digest is also in Sigstore's public log), and asks the server to run that digest; the server's
   deploy key can do nothing else;
4. records the deploy as a line on this repository's `deploys` branch: when, which service, the
   image's digest, the commit and the run.

Each server says what it runs: `https://mailbox.bramble.sh/version` and
`https://relay.bramble.sh/version` answer with the image's digest and the commit.

## The hourly check

`.github/workflows/server-watch.yml` runs `scripts/server-watch.ts` for each service. It passes
when:

- what `/version` says is the newest deploy of that service on the `deploys` branch;
- that line was written by a successful `server-deploy.yml` run from `main`, for that commit, and
  the commit is on `main`;
- GitHub attests that the image's digest was built by that workflow, from that commit, on GitHub's
  own runners.

Once a day it also rebuilds the image from that commit and requires the same digest. Anyone can do
the same with Docker: `node scripts/server-watch.ts mailbox --rebuild`.

## What it does not cover

- **The server reports its own build.** A server that lied about what it runs would pass.
- **It detects; it does not prevent.** The apps don't refuse a service that fails the check. A
  change could serve for up to an hour before a report fails.
- **Billing** is separate and closed source. The mailbox's code, checked here, decides what billing
  can do through its accounts API: open an account, find one by its number, credit, freeze and
  delete. What billing does with that is outside this.
- **TURN** runs on the same server (coturn); the relay's code, checked here, decides who gets a
  credential.
- **The relay's old address.** Released apps reach the relay at
  `bramble-relay.flythenimbus.workers.dev`, a Worker that passes everything on to
  `relay.bramble.sh` (`services/nostr-relay/cf-worker/src/forwarder.ts`). It is deployed by
  `service-deploy.yml` and checked hourly by `service-watch.yml`.
- **The website** is served by the same server. Its pages are built from this repository's
  `website/` and the private repository bramble-sh/website, and aren't attested. Desktop updates
  are covered on their own: one installs only if it is in the public Sigsum logs
  (docs/update-transparency.md).

## If the check fails

1. **A deploy is under way, or failed partway.** The next good deploy clears it; say so publicly if
   the report stays red.
2. **A change was made another way** (an emergency fix): say publicly what it was and why, then
   deploy through the workflow.
3. **"didn't answer" or "couldn't …"**: the server is down, or the check or an API changed. Fix it.
4. **Anything else**: assume someone other than the maintainer changed the server. Say so publicly
   and find out how.
