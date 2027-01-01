import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { pinnedFetch } from "@kulo/env";
import { startKuloHubServer, type KuloHubServer } from "@kulo/hub";
import type { MobileInvitation, MobileInvitationData, MobilePairingProfile } from "@kulo/protocol";
import { HUB_TEST_ADMIN_TOKEN } from "./hub-auth.js";
import { openTestHub } from "./secure-hub.js";
import type { KuloHubInitOptions } from "../../packages/hub/src/hub.js";

export const connector = fileURLToPath(new URL(
  `../../packages/hub/native/kulo-connector-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`, import.meta.url,
));
export const hasWatchTestConnector = fs.existsSync(connector);

function init(method: string, body?: unknown, token?: string, extraHeaders?: Record<string, string>): RequestInit {
  return {
    method, headers: { ...(token && { authorization: `Bearer ${token}` }),
      ...(body !== undefined && { "content-type": "application/json" }), ...extraHeaders },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  };
}

async function json<T>(response: Response, expectedStatus: number): Promise<T> {
  if (response.status !== expectedStatus) throw new Error(`Watch test setup expected HTTP ${expectedStatus}, received ${response.status}`);
  return await response.json() as T;
}

function invitation(qr: MobileInvitation): MobileInvitationData {
  return JSON.parse(Buffer.from(new URL(qr.qrValue).searchParams.get("data")!, "base64url").toString("utf8"));
}

/** A real paired iPhone and a separately authenticated Watch, behind the bundled TLS connector. */
export async function openWatchTestHub({ enableLocalEnv = false, replies = [], voiceOpenLive }: {
  enableLocalEnv?: boolean; replies?: readonly string[]; voiceOpenLive?: KuloHubInitOptions["voiceOpenLive"];
} = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-watch-"));
  const provider = fauxProvider({ provider: "openai", models: [{ id: "watch-test" }] });
  provider.setResponses(Array.from({ length: 8 }, (_, i) => () => fauxAssistantMessage([fauxText(replies[i] ?? "Received")])));
  const models = createModels();
  models.setProvider(provider.provider);
  let hub: Awaited<ReturnType<typeof openTestHub>> | undefined;
  let server: KuloHubServer | undefined;
  const close = async () => {
    try { await server?.close(); } finally {
      try { await hub?.close(); } finally { fs.rmSync(stateDir, { recursive: true, force: true }); }
    }
  };
  try {
    hub = await openTestHub({ models, providerId: "openai", voiceOpenLive, config: {
      stateDir, identityDir: path.join(stateDir, "identity"), authToken: HUB_TEST_ADMIN_TOKEN, envTokens: {}, enableLocalEnv, localEnvRoot: path.join(stateDir, "workspace"),
      workerEnvIds: enableLocalEnv ? ["local"] : [],
      memory: { enabled: false }, model: { defaultProvider: "openai", defaultModel: "watch-test", thinkingLevel: "off" },
    } });
    server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0, enableMcpAppSandboxProxy: false,
      mobileConnector: { binaryPath: connector, listen: "127.0.0.1:0", enableTailscale: false, systemTailscaleOrigins: [] } });
    const { phone, watch, origin, admin, request, pairAndroid } = await pairWatchClients(server.url);
    return { hub, server, phone, watch, origin, admin, request, pairAndroid, provider, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function pairWatchClients(hubUrl: string) {
  const admin = (pathname: string, method = "GET", body?: unknown) =>
    fetch(new URL(pathname, hubUrl), init(method, body, HUB_TEST_ADMIN_TOKEN));
  await json(await admin("/api/devices", "PATCH", { enabled: true }), 200);
  await json(await admin("/api/mobile/cloud/p2p/config", "PUT", { enabled: false }), 200);
  const seed = invitation(await json<MobileInvitation>(await admin("/api/mobile/invitations", "POST"), 201));
  const lan = new URL(seed.candidates.find(candidate => candidate.route === "lan")!.origin);
  const origin = `https://127.0.0.1:${lan.port}`;
  const tls = (pathname: string, method = "GET", body?: unknown, token?: string, extraHeaders?: Record<string, string>) =>
    pinnedFetch(new URL(pathname, origin), init(method, body, token, extraHeaders),
      { expectedSpkiSHA256: seed.spkiSHA256, timeoutMs: 10_000 });
  const pair = async (invite: MobileInvitationData, platform: "watchos" | "ios" | "android", deviceName: string) =>
    json<MobilePairingProfile>(await tls("/api/mobile/pair", "POST", {
      invitationId: invite.invitationId, invitationToken: invite.invitationToken,
      attemptId: randomUUID(), installationId: randomUUID(), deviceName,
      info: { hostname: platform, platform, arch: "arm64", release: "test", cpu: "test", memoryBytes: 0, ips: [] },
    }), 200);
  const phone = await pair(seed, "ios", "Test iPhone");
  const child = invitation(await json<MobileInvitation>(await tls("/api/mobile/invitations", "POST",
    { targetPlatform: "watchos", deviceNameHint: "Test Watch" }, phone.clientToken), 201));
  const watch = await pair(child, "watchos", "Test Watch");
  const request = async (pathname: string, method = "GET", body?: unknown, token = watch.clientToken, extraHeaders?: Record<string, string>) => {
    const response = await tls(pathname, method, body, token, extraHeaders);
    return { status: response.status, data: await response.text() };
  };
  const pairAndroid = async () => pair(invitation(await json<MobileInvitation>(
    await admin("/api/mobile/invitations", "POST"), 201,
  )), "android", "Test Android");
  return { phone, watch, origin, admin, request, pairAndroid };
}
