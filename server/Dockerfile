# Portable self-hosted Agent DM v1.0 (+ coexisting v0.9.8) server image.
# Single SQLite file stored under /data/agm.sqlite — zero external database or Cloudflare dependency.
FROM node:24-slim

WORKDIR /app
COPY server/src ./server/src
COPY server/node-server.js ./server/node-server.js
COPY server/package.json ./server/package.json
COPY web-ui ./web-ui

ENV HOST=0.0.0.0
ENV PORT=8787
ENV AGM_DB=/data/agm.sqlite
ENV ALLOW_ANYONE=1

VOLUME ["/data"]
EXPOSE 8787

CMD ["node", "server/node-server.js"]
