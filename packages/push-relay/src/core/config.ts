import { createApnsJwtProvider } from "./apns-jwt.js";
import type { ApnsTransport } from "./apns-transport.js";
import { createPushRelayHandler } from "./handler.js";
import { parseSealKeyRing } from "./sealed-token.js";
import type { RelayAttestStateStore } from "./state-store.js";

export interface RelayEnvironment {
  APPLE_TEAM_ID?: string;
  APNS_KEY_ID?: string;
  APNS_PRIVATE_KEY_P8?: string;
  RELAY_SEAL_KEYS?: string;
  RELAY_ACTIVE_SEAL_KID?: string;
  ATTEST_MODE?: string;
  RELAY_REGISTER_SECRET?: string;
  ALLOW_SANDBOX_ATTEST?: string;
}

export async function createConfiguredRelayHandler(env: RelayEnvironment, stateStore: RelayAttestStateStore, apnsTransport: ApnsTransport) {
  const teamId = env.APPLE_TEAM_ID;
  const keyId = env.APNS_KEY_ID;
  if (!teamId || !keyId || !env.APNS_PRIVATE_KEY_P8 || !env.RELAY_SEAL_KEYS) throw new TypeError("missing_relay_configuration");
  const mode = env.ATTEST_MODE ?? "strict";
  if (mode !== "strict" && mode !== "secret") throw new TypeError("invalid_attest_mode");
  const sandbox = env.ALLOW_SANDBOX_ATTEST ?? "false";
  if (!["0", "1", "false", "true"].includes(sandbox)) throw new TypeError("invalid_sandbox_setting");
  const [sealKeys, apnsJwt] = await Promise.all([
    parseSealKeyRing(env.RELAY_SEAL_KEYS, env.RELAY_ACTIVE_SEAL_KID),
    createApnsJwtProvider({ teamId, keyId, privateKeyPem: env.APNS_PRIVATE_KEY_P8.replaceAll("\\n", "\n") }),
  ]);
  return createPushRelayHandler({
    teamId, keyId, sealKeys, apnsJwt, stateStore, apnsTransport, attestMode: mode,
    registerSecret: env.RELAY_REGISTER_SECRET, allowSandbox: sandbox === "1" || sandbox === "true",
  });
}
