# The site functions for bramble.sh off Cloudflare. Built from the repository root:
#   docker build -f services/site-fns/Dockerfile .
# Node runs the TypeScript as is; src/hooks.mjs resolves website/functions' extensionless imports.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
ENV NODE_ENV=production
WORKDIR /app
COPY website/functions website/functions
COPY services/site-fns/src services/site-fns/src
COPY services/site-fns/LICENSE services/site-fns/LICENSE
RUN mkdir /data && chown node:node /data
USER node
ENV PORT=8080 DATA_DIR=/data
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
	CMD wget -qO /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
EXPOSE 8080
CMD ["node", "--import", "./services/site-fns/src/hooks.mjs", "services/site-fns/src/server.ts"]
