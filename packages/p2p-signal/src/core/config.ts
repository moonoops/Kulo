// SPDX-License-Identifier: Apache-2.0
import { hexEncode, sha256, utf8Encode } from "./base64.js";
import { createSignalHandler, type SignalHandlerBundle, type SignalHandlerDeps, type SignalRoomBroker } from "./handler.js";
import { parseIceServersJson, type SignalIceServer } from "./ice-config.js";
import {
  parsePlayIntegrityCertDigests, parsePlayIntegrityPublicKeysJson, type PlayIntegrityJwk,
} from "./play-integrity.js";
import { parseSealKeyRing, type SealKeyRing } from "./sealed-token.js";
import type { SignalAuthStateStore } from "./state-store.js";

export interface SignalEnvironment {
  APPLE_TEAM_ID?: string;
  SIGNAL_SEAL_KEYS?: string;
  SIGNAL_ACTIVE_SEAL_KID?: string;
  ATTEST_MODE?: string;
  SIGNAL_REGISTER_SECRET?: string;
  ALLOW_SANDBOX_ATTEST?: string;
  REQUIRE_HUB_WS_PROOF?: string;
  PLAY_INTEGRITY_CERT_DIGESTS?: string;
  PLAY_INTEGRITY_PUBLIC_KEYS?: string;
  SIGNAL_ICE_SERVERS_JSON?: string;
}

export interface ParsedSignalSettings {
  readonly fingerprint: string;
  readonly teamId: string;
  readonly sealKeysRaw: string;
  readonly activeSealKid?: string;
  readonly attestMode: "strict" | "secret";
  readonly registerSecret?: string;
  readonly allowSandbox: boolean;
  readonly requireHubWsProof: boolean;
  readonly playIntegrityCertDigests: readonly string[];
  readonly playIntegrityPublicKeys: readonly PlayIntegrityJwk[];
  readonly iceServers: readonly SignalIceServer[];
}

function parseBoolFlag(raw: string | undefined, defaultValue: boolean, errorCode: string): boolean {
  if (raw === undefined) return defaultValue;
  if (!["0", "1", "false", "true"].includes(raw)) throw new TypeError(errorCode);
  return raw === "1" || raw === "true";
}

export async function parseSignalSettings(env: SignalEnvironment): Promise<ParsedSignalSettings> {
  const teamId = env.APPLE_TEAM_ID;
  const sealKeysRaw = env.SIGNAL_SEAL_KEYS;
  if (!teamId || !sealKeysRaw) throw new TypeError("missing_signal_configuration");
  if (!/^[A-Z0-9]{10}$/.test(teamId)) throw new TypeError("invalid_apple_team_id");
  const attestMode = env.ATTEST_MODE ?? "strict";
  if (attestMode !== "strict" && attestMode !== "secret") throw new TypeError("invalid_attest_mode");
  if (attestMode === "secret" && !env.SIGNAL_REGISTER_SECRET) throw new TypeError("missing_register_secret");
  const allowSandbox = parseBoolFlag(env.ALLOW_SANDBOX_ATTEST, false, "invalid_sandbox_setting");
  const requireHubWsProof = parseBoolFlag(env.REQUIRE_HUB_WS_PROOF, false, "invalid_hub_ws_proof_setting");
  const playIntegrityCertDigests = parsePlayIntegrityCertDigests(env.PLAY_INTEGRITY_CERT_DIGESTS);
  const playIntegrityPublicKeys = parsePlayIntegrityPublicKeysJson(env.PLAY_INTEGRITY_PUBLIC_KEYS);
  const iceServers = parseIceServersJson(env.SIGNAL_ICE_SERVERS_JSON);

  const [sealKeysDigest, registerSecretDigest, playKeysDigest] = await Promise.all([
    sha256(utf8Encode(sealKeysRaw)).then(hexEncode),
    attestMode === "secret" ? sha256(utf8Encode(env.SIGNAL_REGISTER_SECRET!)).then(hexEncode) : Promise.resolve(""),
    env.PLAY_INTEGRITY_PUBLIC_KEYS ? sha256(utf8Encode(env.PLAY_INTEGRITY_PUBLIC_KEYS)).then(hexEncode) : Promise.resolve(""),
  ]);
  const fingerprint = [
    teamId,
    attestMode,
    allowSandbox ? "1" : "0",
    requireHubWsProof ? "1" : "0",
    env.SIGNAL_ACTIVE_SEAL_KID ?? "",
    sealKeysDigest,
    registerSecretDigest,
    playIntegrityCertDigests.join(","),
    playKeysDigest,
    env.SIGNAL_ICE_SERVERS_JSON ?? "",
  ].join("\0");

  return {
    fingerprint,
    teamId,
    sealKeysRaw,
    activeSealKid: env.SIGNAL_ACTIVE_SEAL_KID,
    attestMode,
    registerSecret: env.SIGNAL_REGISTER_SECRET,
    allowSandbox,
    requireHubWsProof,
    playIntegrityCertDigests,
    playIntegrityPublicKeys,
    iceServers,
  };
}

export async function createConfiguredSignalHandler(
  env: SignalEnvironment,
  authStore: SignalAuthStateStore,
  roomBroker: SignalRoomBroker,
  overrides: Partial<Pick<SignalHandlerDeps, "now" | "trustedRoots" | "rateLimits" | "decodePlayIntegrityToken" | "log">> = {},
): Promise<{ handler: SignalHandlerBundle; sealKeys: SealKeyRing; settings: ParsedSignalSettings }> {
  const settings = await parseSignalSettings(env);
  const sealKeys = await parseSealKeyRing(settings.sealKeysRaw, settings.activeSealKid);
  const handler = createSignalHandler({
    teamId: settings.teamId,
    sealKeys,
    authStore,
    roomBroker,
    attestMode: settings.attestMode,
    registerSecret: settings.registerSecret,
    allowSandbox: settings.allowSandbox,
    requireHubWsProof: settings.requireHubWsProof,
    playIntegrityCertDigests: settings.playIntegrityCertDigests,
    playIntegrityPublicKeys: settings.playIntegrityPublicKeys,
    iceServers: settings.iceServers,
    ...overrides,
  });
  return { handler, sealKeys, settings };
}
