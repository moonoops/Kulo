// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import {
  createNodeEdgeHttpServer, parseNodeServerBaseEnv, runNodeEdgeMainIfEntry, type ProcessEnvMap,
} from "@kulo/edge-core/node";
import { createConfiguredRelayHandler } from "../core/handler.js";
import { NodeApnsTransport } from "./node-apns.js";
import { NodeSqliteRelayStateStore } from "./node-sqlite-store.js";

type NodeRelayHandler = (request: Request, context: { clientKey?: string }) => Promise<Response> | Response;

export function loadNodeRelayConfigFromEnv(env: ProcessEnvMap = process.env) {
  const base = parseNodeServerBaseEnv(env, {
    defaultPort: "8080", dbEnvVar: "RELAY_SQLITE_PATH", defaultDbPath: "./relay-state.sqlite",
  });
  return {
    ...base,
    proxyUrl: env.APNS_PROXY_URL ?? env.HTTPS_PROXY ?? env.https_proxy ?? null,
    relayEnv: {
      APPLE_TEAM_ID: env.APPLE_TEAM_ID, APNS_KEY_ID: env.APNS_KEY_ID,
      APNS_PRIVATE_KEY_P8: env.APNS_PRIVATE_KEY_P8 || (env.APNS_PRIVATE_KEY_PATH
        ? readFileSync(env.APNS_PRIVATE_KEY_PATH, "utf8") : undefined),
      RELAY_SEAL_KEYS: env.RELAY_SEAL_KEYS, RELAY_ACTIVE_SEAL_KID: env.RELAY_ACTIVE_SEAL_KID,
      ATTEST_MODE: env.ATTEST_MODE, RELAY_REGISTER_SECRET: env.RELAY_REGISTER_SECRET,
      ALLOW_SANDBOX_ATTEST: env.ALLOW_SANDBOX_ATTEST,
    },
  };
}

export interface NodeRelayServerOptions { handler: NodeRelayHandler; trustProxy?: boolean }
export const createNodePushRelayServer = (options: NodeRelayServerOptions): Server =>
  createNodeEdgeHttpServer({ origin: "http://relay.invalid", trustProxy: options.trustProxy, fetch: options.handler });

export async function createConfiguredNodePushRelayServer(config = loadNodeRelayConfigFromEnv()): Promise<Server> {
  const transport = new NodeApnsTransport({ proxyUrl: config.proxyUrl });
  const store = new NodeSqliteRelayStateStore(config.databasePath);
  const cleanup = () => { transport.close(); store.close(); };
  try {
    const handler = await createConfiguredRelayHandler(config.relayEnv, store, transport);
    return createNodePushRelayServer({ handler, trustProxy: config.trustProxy }).once("close", cleanup);
  } catch (err) { cleanup(); throw err; }
}

runNodeEdgeMainIfEntry(import.meta.url, async () => {
  const config = loadNodeRelayConfigFromEnv();
  return { server: await createConfiguredNodePushRelayServer(config), host: config.host, port: config.port };
}, "Push relay");
