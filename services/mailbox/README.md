# Mailbox server

Store-and-forward sync for devices that are never online at the same time: it holds sealed
changes and files only until every device in the group has them, then deletes them. The design
is [../../docs/mailbox-service.md](../../docs/mailbox-service.md); the server reads nothing it
stores, and every request is signed by a device in the group.

Licensed AGPL-3.0-only (see [LICENSE](LICENSE)), like every server in `services/` and unlike the
rest of the repository (GPL-3.0-only): anyone who runs a modified mailbox for others must offer
them its source.

## Run it

Node 24 runs the TypeScript directly; there is no build step.

```sh
pnpm install
pnpm --filter bramble-mailbox-server start     # http://localhost:7401
```

`GET /health` answers `ok`. Everything else is under `/v1` and needs a signed request from the
app.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `7401` | Port to listen on (the signalling relay uses 7400). |
| `DATA_DIR` | `./data` | Where `mailbox.db` and the `bodies/` directory live. Back it up or not: everything in it is in transit, and the apps hold the real copies. If it's lost, the apps set the mailbox up again and send each other a full copy once, so what was waiting in it still arrives. |
| `MAILBOX_TOKEN` | unset | When set (at least 16 of `A-Z a-z 0-9 _ -`), every `/v1` request must carry it, which makes the mailbox private to whoever has the token. A request without it gets `403 token_required`, which the app shows as "The server didn't accept the access token". `/health` stays open. |
| `MAILBOX_TOKEN_FILE` | unset | A file holding `MAILBOX_TOKEN` instead (one final newline is ignored), so the token stays out of the environment and the service file. Set one or the other, not both. Read once at start: restart to change it. |
| `RETENTION_MAX_DAYS` | `365` | The longest anything is held for a device that never collects it. Clients can ask for less, never more. |
| `FROZEN` | `0` | `1` while the data moves to another server: reads are answered, anything that writes gets 503 with `Retry-After` (the apps try again later), and the sweep waits. The hosted Worker reads it from `wrangler.jsonc`, so a freeze is a commit. |
| `QUOTA_BYTES` | unset | The most one mailbox may hold at once. Unset means no limit. |

An invalid value stops the server before it listens, naming the variable (never its value).
The server logs its listening line and errors only: no requests, no addresses. An unexpected
error is logged as the database's own message, never with the request.

With systemd, keep the token itself out of `Environment=` lines: NixOS, for one, writes unit
files to the world-readable Nix store. Point `MAILBOX_TOKEN_FILE` at a file only the service's
user can read, as sops-nix and agenix make with their owner set:

```ini
[Service]
Environment=MAILBOX_TOKEN_FILE=/run/secrets/mailbox-token
```

Or, on systemd 248 or later, let systemd hand over a file only root can read:

```ini
[Service]
LoadCredential=mailbox-token:/etc/bramble/mailbox-token
Environment=MAILBOX_TOKEN_FILE=/run/credentials/bramble-mailbox.service/mailbox-token
```

Write the path out with your unit's name rather than `%d`. A systemd older than 248 ignores both
`LoadCredential=` and `%d`, and the mailbox would start with no token at all; with the path
written out, it finds no file and refuses to start.

### Docker

Prebuilt images for amd64 and arm64 are on GitHub's container registry and, as
`bramblepass/mailbox`, on Docker Hub: the same image on both. Pin a version, such as `:0.1.0`, to
choose when you upgrade:

```sh
docker run -d -p 7401:7401 -v bramble-mailbox:/data ghcr.io/bramble-sh/mailbox:latest
```

To build it yourself instead, build from the repository root, because the server shares the sync
protocol with the apps. It needs BuildKit, Docker's default builder: the legacy one ignores
`Dockerfile.dockerignore` and sends the whole repository.

```sh
docker build -f services/mailbox/Dockerfile -t bramble-mailbox .
```

The server runs as the unprivileged `node` user, uid 1000, with `DATA_DIR=/data`, and reports its
health from `/health`. A named volume gets the right owner by itself; a bind-mounted data directory
must be writable by uid 1000 (`chown 1000:1000`), or the server stops at start with "Can't write to
DATA_DIR".

To run it as a uid no person on the host has, give Docker that uid with group 0:
`docker run --user 1234:0 ...`, or `user: "1234:0"` in Compose. The image's `/data` is writable by
group 0, so a new named volume works as it is. A bind-mounted data directory or token file then needs
that uid where this section says 1000, and so does a volume an older image made.

For a private mailbox, mount the token as a file, as Docker and Compose secrets do. Compose mounts
a file secret with its owner and mode from the host, so the file must be readable by uid 1000 too,
or the server stops with "Unreadable MAILBOX_TOKEN_FILE (EACCES)":

```yaml
services:
  mailbox:
    image: ghcr.io/bramble-sh/mailbox:latest
    ports: ["7401:7401"]
    volumes: ["mailbox:/data"]
    environment:
      MAILBOX_TOKEN_FILE: /run/secrets/mailbox_token
    secrets: [mailbox_token]
secrets:
  mailbox_token:
    file: ./mailbox_token.txt
volumes:
  mailbox:
```

For phones and tablets, and devices off your network, put it behind a TLS reverse proxy and give
the app `https://<host>`. The phone apps can't use a plain `http://` address: Android refuses
cleartext to any host but a Yggdrasil address (below), and iOS to a host name. Use a publicly
trusted certificate (Let's Encrypt, say). A certificate authority you install yourself works on
Android from the app's release after 0.42.1; earlier ones ignore it. The token goes in the app's
mailbox settings, never in the URL, so it cannot end up in a proxy's access log.

The one exception is a server reached over [Yggdrasil](https://yggdrasil-network.github.io/): a
`200::/7` address is derived from the node's key, so the overlay already authenticates the host
and encrypts the link, and Android takes `http://[2xx:…]:7401` (and `ws://` for the relay) as it
is. The Yggdrasil app has to be running on the phone: the request goes over its VPN or isn't sent.
The check is on the address literal, never on a name that resolves to one.

The app keeps the address and token as one synced setting of the vault, so every device in the vault
gets both from whichever device set them, and a removed device keeps them. To shut a removed device
out of the server, change the token. Change it in the app first: the app's last round with the old
token hands the new one to devices that only meet through the mailbox. Once each device has synced,
change it here and restart. If you change it here first, those devices can't reach the server until
they sync with another device directly or someone enters the new token on them.

### Check where an image came from

Each published image comes with a build provenance attestation: a record, signed through GitHub
while [the publishing workflow](../../.github/workflows/server-images.yml) runs, of the image's
digest, the commit it was built from and the workflow that built it. Check one with the GitHub
CLI, signed in with `gh auth login`:

```sh
gh attestation verify oci://ghcr.io/bramble-sh/mailbox:0.1.0 \
  --repo bramble-sh/bramble \
  --signer-workflow bramble-sh/bramble/.github/workflows/server-images.yml
```

It checks the copy on Docker Hub the same way (`oci://docker.io/bramblepass/mailbox:0.1.0`). It
fails if the image wasn't built by that workflow in this repository, or was changed after it was
built. It doesn't vouch for the code itself, and `docker pull` doesn't run it for you.

## Hosted, on Node

The same server runs the hosted service when `ACCOUNT_KEY` is set: mailboxes belong to paid
accounts as on the Worker (`src/hosted`), and billing reaches the accounts on a second port.

| Variable | |
|---|---|
| `ACCOUNT_KEY` (or `_FILE`) | 32 random bytes, base64: keys the hash an account number is stored as. |
| `ACCOUNTS_TOKEN` (or `_FILE`) | At least 32 of A-Z a-z 0-9 _ -: billing's bearer token for the accounts API. |
| `ACCOUNTS_PORT` | The accounts API, default 7402, not `PORT`. Reachable from billing's network only; never publish it. |
| `ACCOUNTS_HOST` | The address the accounts API listens on, default `127.0.0.1`, this machine alone. For billing on another machine or container, set it to the address on billing's network. |
| `ACCOUNT_QUOTA_BYTES`, `ACCOUNT_MAX_MAILBOXES` | Per account, default 1 GB and 20. |
| `ADDRESS_HEADER` | Where the reverse proxy names the requester (its last entry), default `x-forwarded-for`. A request without it is limited by its connection's address. |
| `TRUST_PROXY` | Who may name it: the reverse proxy's address or network, comma-separated (`172.30.0.2, fd30::/64`). Anyone else is limited by their connection's address. Default: this machine and private networks. If others on those can reach `PORT` without going through the proxy, name the proxy alone. |

`MAILBOX_TOKEN` isn't taken in hosted mode: accounts decide who may open a mailbox.

The accounts API is `POST /v1/accounts/<method>` with `{"args": [...]}`, the methods of
`AccountsRpc` (`src/hosted/service.ts`), each argument checked against its type, answering
`{"result": ...}` or `{"error": "<message>"}`. Rate limits are the Worker's thresholds, counted in
the process.

## Hosted (Cloudflare)

The hosted mailbox is the same app as a Worker (`src/worker`): D1 holds the metadata, R2 every
body, a cron runs the retention sweep hourly, and accounts decide who may post. Billing is a
separate, closed-source Worker that reaches accounts only through the `Accounts` RPC entrypoint
(`AccountsRpc` in `src/worker/rpc.ts`), so this one never sees payment data. Its suite runs in
workerd against local D1 and R2:

```sh
pnpm --filter bramble-mailbox-server test     # the Node suite, then the Worker's
```

To deploy it, once, from `services/mailbox`:

Both stores go in the EU jurisdiction (the owner's decision), which can't be changed once they
exist: Worker code still runs near each user, but the data rests in the EU.

1. `pnpm exec wrangler d1 create bramble-mailbox --jurisdiction eu`, and put the id it prints in `wrangler.jsonc`
   (`d1_databases[0].database_id`).
2. `pnpm exec wrangler r2 bucket create bramble-mailbox-bodies --jurisdiction eu` (the binding in
   `wrangler.jsonc` already names the jurisdiction).
3. `pnpm exec wrangler d1 migrations apply bramble-mailbox --remote` (the `drizzle/` folder).
4. Put `{"ACCOUNT_KEY": "<the output of openssl rand -base64 32>"}` in a private file. Keep a copy
   somewhere safe: losing it makes every stored account number unresolvable.
5. `pnpm exec wrangler deploy --secrets-file <that file>`, then check `GET /health` answers `ok`.
   `wrangler.jsonc` serves it at `mailbox.bramble.sh`, the address the apps and the website use
   (bramble.sh's DNS must be on the same Cloudflare account). Hosted anywhere else, point that name
   at it instead; no app needs an update.

Every deploy after that goes through `.github/workflows/service-deploy.yml` (`gh workflow run
service-deploy.yml -f service=mailbox`): from `main`, once CI has passed, with one approval. It applies new migrations,
deploys with the commit as the version's tag, and attests the bundle. An hourly public check holds
the live Worker to that commit and reports any change made another way, a deploy from a laptop or a
query run on the database by hand included (docs/hosted-service-transparency.md). The rate limits
and the quota are in `wrangler.jsonc`. Workers Logs is on without invocation logs, and traces are off, because both
would record URLs that hold mailbox ids.

Deploying it alone sells nothing: accounts are opened and paid for through the billing Worker and
the website's account page (`website/src/pages/account`). Without them a hosted mailbox can be
created only on an account opened by hand through the RPC.

### The sandbox

A second mailbox, `bramble-mailbox-sandbox` at `mailbox-sandbox.bramble.sh`, is for testing
against the Stripe sandbox: its own D1 database, R2 bucket (both EU) and `ACCOUNT_KEY`, so nothing
bought with a test card reaches a real account. It is the `sandbox` environment in
`wrangler.jsonc`, deployed with `--env sandbox` on every command (`d1 migrations apply
bramble-mailbox-sandbox --remote --env sandbox`, `deploy --env sandbox`); a plain deploy is the
hosted mailbox. Its billing is the sandbox billing Worker, which credits this mailbox only.

To use it, deploy the website's sandbox build with `pnpm --filter website deploy:sandbox` (the
account page at `https://sandbox.bramble-website-chc.pages.dev`, against both sandbox Workers; or
run it locally: the account page under any `astro dev` uses the sandbox Workers, and `dev:sandbox`
also shows the flagged pages) and build an app with `--mode sandbox` (for
example `pnpm --filter @vault/platform-extension exec vite build --mode sandbox`, or
`vite --mode sandbox` for the mobile and desktop dev servers): its hosted mailbox and account page
are then the sandbox's. A release build can't reach either address.
