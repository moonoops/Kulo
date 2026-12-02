FROM node:22-slim AS build
WORKDIR /build
COPY package.json tsconfig.json tsconfig.node.json ./
RUN npm install --include=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
RUN ./node_modules/.bin/tsc -p tsconfig.node.json

FROM node:22-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 RELAY_SQLITE_PATH=/data/relay-state.sqlite
WORKDIR /opt/relay
COPY package.json LICENSE ./
COPY --from=build /build/dist/node ./dist/node
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/healthz', {signal: AbortSignal.timeout(3000)}).then(r => { if (!r.ok) process.exitCode = 1 }).catch(() => { process.exitCode = 1 })"]
CMD ["node", "dist/node/adapters/node-server.js"]
