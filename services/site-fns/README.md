# site-fns

The site functions of bramble.sh (`website/functions`, Cloudflare Pages Functions today) behind a
small Node server, for running the site off Cloudflare. The handlers are the same files; only
their surroundings differ:

- **Routes**: `/latest/<platform>`, `/ios/latest.json`, `/whats-new/<target>/<version>`,
  `/api/checks`, and the README's badges `/api/version/<platform>` and `/api/downloads/<platform>`,
  plus `/healthz`. Everything else is the static sites' (Caddy serves them). A path with a
  malformed escape is a 404.
- **The cache** (`RELEASES_KV`) is a JSON file in `DATA_DIR`, so the last good answers from
  GitHub and Apple outlive a restart. Pages' per-location Cache API has no equivalent here and
  isn't needed: there is one location.
- **The public address**: each request is rebuilt from `X-Forwarded-Host` and
  `X-Forwarded-Proto`, which the reverse proxy sets, so redirects point at bramble.sh.
- **Imports**: website/functions imports its modules without an extension, which Pages' bundler
  allows; `src/hooks.mjs` lets Node do the same. No build step and no dependencies.

Settings: `PORT` (8080), `DATA_DIR` (`/data`), and optionally `GITHUB_TOKEN`, for GitHub's higher
rate limit; unauthenticated calls stay well inside the anonymous one at these refresh rates. A call
out (GitHub, Apple, the blog index) gives up after 10 seconds, and the last good answer is served.
On SIGTERM it finishes what's in flight and stops.

```sh
pnpm test        # from this folder; or `pnpm test:scripts` from the repository root
docker build -f services/site-fns/Dockerfile .   # from the repository root
```
