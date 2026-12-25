# The self-hosted mailbox server (see README.md). Built from the repository root, because the server
# shares the sync protocol with the apps (packages/core):
#
#   docker build -f services/mailbox/Dockerfile -t bramble-mailbox .
#   docker run -p 7401:7401 -v bramble-mailbox:/data bramble-mailbox    # http://localhost:7401
#
# Configured like `pnpm start`, through the variables in README.md. DATA_DIR is /data, and the
# server runs as uid 1000 unless `--user` names another: a bind-mounted data directory or token
# file must be readable by that uid.
# Needs BuildKit (Docker's default builder) for Dockerfile.dockerignore; the legacy builder sends
# the whole repository as the context.

# node:24-trixie-slim, by digest so a rebuild gets the same base.
ARG NODE_IMAGE=node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
# Node 24 ships a corepack too old for pnpm 12.
RUN npm install -g corepack@0.37.0 && corepack enable
# The lockfile and only the two manifests the server needs, so this layer stays cached until a
# dependency changes. Production dependencies of the server alone; zod also goes in
# /app/node_modules, where the protocol file shared with packages/core finds it. No install
# scripts run: better-sqlite3 loads the binary it ships for this platform.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY services/mailbox/package.json services/mailbox/
# pnpm's own state files record when it ran, and nothing reads them at run time: gone, so the same
# commit builds the same image.
RUN pnpm install --frozen-lockfile --prod --ignore-scripts --filter bramble-mailbox-server \
		--config.public-hoist-pattern=zod \
	&& rm -f node_modules/.modules.yaml node_modules/.pnpm-workspace-state-v1.json

FROM ${NODE_IMAGE}
ENV NODE_ENV=production DATA_DIR=/data
WORKDIR /app
# The licences: the mailbox is AGPL-3.0-only, the protocol file from packages/core GPL-3.0-only.
COPY LICENSE ./
COPY services/mailbox/LICENSE services/mailbox/
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/services/mailbox/node_modules services/mailbox/node_modules
COPY packages/core/package.json packages/core/
COPY packages/core/src/sync/mailbox/protocol.ts packages/core/src/sync/mailbox/
COPY services/mailbox/package.json services/mailbox/
COPY services/mailbox/drizzle services/mailbox/drizzle
COPY services/mailbox/src services/mailbox/src
# Group 0's too, so `--user <uid>:0` can write it: a uid no person on the host has (#325).
RUN mkdir /data && chown node:0 /data && chmod 770 /data
USER node
VOLUME /data

# GET /health answers ok. The image has no curl or wget, so Node asks.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
	CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT || 7401}/health`).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

EXPOSE 7401
# Hosted mode only: billing's accounts API, for the internal network.
EXPOSE 7402
# Node runs the TypeScript directly, and closes the server on SIGTERM as PID 1.
CMD ["node", "services/mailbox/src/node/bin.ts"]
