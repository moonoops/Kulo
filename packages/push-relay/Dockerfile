# Build from workspace root: docker build -f packages/push-relay/Dockerfile .
FROM node:22-slim AS build
WORKDIR /workspace
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/edge-core/package.json packages/edge-core/tsconfig.json packages/edge-core/tsconfig.node.json ./packages/edge-core/
COPY packages/push-relay/package.json packages/push-relay/tsconfig.json packages/push-relay/tsconfig.node.json ./packages/push-relay/
RUN pnpm install --frozen-lockfile --filter @kulo/push-relay...
COPY packages/edge-core/src ./packages/edge-core/src
COPY packages/push-relay/src ./packages/push-relay/src
RUN pnpm --filter @kulo/push-relay... build

FROM node:22-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 RELAY_SQLITE_PATH=/data/relay-state.sqlite
WORKDIR /opt/relay
COPY packages/push-relay/package.json packages/push-relay/LICENSE ./
COPY --from=build /workspace/packages/push-relay/dist/node ./dist/node
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz', {signal: AbortSignal.timeout(3000)}).then(r => { if (!r.ok) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })"]
CMD ["node", "dist/node/adapters/node-server.js"]
