# syntax=docker/dockerfile:1
# Build from workspace root: docker build -f packages/bridge-relay/Dockerfile .
FROM node:22.24.0-bookworm-slim AS base

FROM base AS build
WORKDIR /workspace
RUN corepack enable pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm validates workspace:* links in the root manifest even with a project filter.
COPY --parents packages/*/package.json ./
RUN pnpm install --frozen-lockfile --filter @kulo/bridge-relay...
COPY --parents packages/edge-core/tsconfig*.json packages/bridge-relay/tsconfig*.json ./
COPY packages/edge-core/src ./packages/edge-core/src
COPY packages/bridge-relay/src ./packages/bridge-relay/src
RUN pnpm --filter @kulo/bridge-relay... build

FROM base
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8789 BRIDGE_SQLITE_PATH=/data/bridge-state.sqlite
WORKDIR /opt/bridge-relay
COPY packages/bridge-relay/package.json packages/bridge-relay/LICENSE ./
COPY --from=build /workspace/packages/bridge-relay/dist/node ./dist/node
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8789
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz', {signal: AbortSignal.timeout(3000)}).then(r => { if (!r.ok) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })"]
CMD ["node", "dist/node/adapters/node-server.js"]
