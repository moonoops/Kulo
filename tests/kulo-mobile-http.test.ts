import { openTestHub } from "./helpers/secure-hub.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { KuloHub, startKuloHubServer, AssistantDoc, situationIdFromKey, upsertAssistantCardInDoc } from "@kulo/hub";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import WebSocket from "ws";
import type { MobileInvitation, MobileInvitationData, MobilePairingProfile, MobilePublicProfile } from "@kulo/protocol";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { MobileConnector } from "../packages/hub/src/mobile-connector.js";

const executable = fileURLToPath(new URL(`../packages/hub/native/kulo-connector-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`, import.meta.url));
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-mobile-http-"));
  cleanup.push(() => fs.rmSync(stateDir, { force: true, recursive: true }));
  const provider = fauxProvider({ provider: "openai", models: [{ id: "mobile-test" }] });
  provider.setResponses([() => fauxAssistantMessage([fauxText("已连接")])]);
  const models = createModels(); models.setProvider(provider.provider);
  const hub = await openTestHub({ models, providerId: "openai", config: { stateDir,
    host: "127.0.0.1", authToken: HUB_TEST_ADMIN_TOKEN, envTokens: {}, enableLocalEnv: false,
    workerEnvIds: [], memory: { enabled: false },
    model: { defaultProvider: "openai", defaultModel: "mobile-test", thinkingLevel: "off", baseUrl: "http://127.0.0.1:9/v1" } } });
  cleanup.push(() => hub.close());
  const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0,
    mobileConnector: { binaryPath: executable, systemTailscaleOrigins: [], enableTailscale: false } });
  cleanup.push(() => server.close());
  const request = (pathname: string, method = "GET", body?: unknown, token = HUB_TEST_ADMIN_TOKEN) => fetch(`${server.url}${pathname}`, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  expect((await request("/api/devices", "PATCH", { enabled: true })).status).toBe(200);
  const response = await request("/api/mobile/invitations", "POST", { name: "Android test" });
  expect(response.status).toBe(201);
  const invitation = await response.json() as MobileInvitation;
  const qr = new URL(invitation.qrValue);
  const data = JSON.parse(Buffer.from(qr.searchParams.get("data")!, "base64url").toString()) as MobileInvitationData;
  const origin = data.candidates.find((candidate) => candidate.route === "lan")!.origin;
  const pairBody = { invitationId: data.invitationId, invitationToken: data.invitationToken,
    installationId: "f3b43bb5-0cca-4a8a-a6a2-9e5535feb538", attemptId: "d2bf7228-cf5b-4acd-bacb-5ddf71956c96", deviceName: "Android test",
    info: { hostname: "test-android", platform: "android", arch: "arm64", release: "16", cpu: "", memoryBytes: 0, ips: [] } };
  return { hub, server, request, invitation, data, origin, pairBody };
}

function tlsRequest(
  origin: string,
  pathname: string,
  method = "GET",
  body?: unknown,
  token?: string,
  extraHeaders?: Record<string, string>,
) {
  return new Promise<{ status: number; data: string }>((resolve, reject) => {
    const req = https.request(new URL(pathname, origin), { method, rejectUnauthorized: false,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...extraHeaders,
      } }, (res) => {
      const buffers: Buffer[] = [];
      res.on("data", (chunk: Buffer) => buffers.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode!, data: Buffer.concat(buffers).toString() }));
      res.on("error", reject);
    });
    req.setTimeout(8_000, () => req.destroy(new Error("Test request timed out")));
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function pairIphone(f: Awaited<ReturnType<typeof fixture>>) {
  const inviteResponse = await f.request("/api/mobile/invitations", "POST", { name: "iPhone 16 Pro" });
  expect(inviteResponse.status).toBe(201);
  const invite = await inviteResponse.json() as MobileInvitation;
  const data = JSON.parse(Buffer.from(new URL(invite.qrValue).searchParams.get("data")!, "base64url").toString()) as MobileInvitationData;
  const paired = await tlsRequest(f.origin, "/api/mobile/pair", "POST", {
    invitationId: data.invitationId, invitationToken: data.invitationToken,
    installationId: randomUUID(), attemptId: randomUUID(), deviceName: "iPhone 16 Pro",
    info: { hostname: "iphone-16-pro", platform: "ios", arch: "arm64", release: "18.3", cpu: "A18 Pro", memoryBytes: 0, ips: [], model: "iPhone17,1" },
  });
  expect(paired.status).toBe(200);
  return JSON.parse(paired.data) as MobilePairingProfile;
}

async function registeredEnv(origin: string, profile: MobilePairingProfile, lease: string) {
  const url = new URL("/ws/env", origin); url.protocol = "wss:";
  const ws = new WebSocket(url, { rejectUnauthorized: false });
  cleanup.push(() => { ws.terminate(); });
  const registered = new Promise<void>((resolve, reject) => {
    ws.once("error", reject);
    ws.on("message", (raw) => { if (JSON.parse(raw.toString()).type === "hub.registered") resolve(); });
  });
  ws.on("open", () => ws.send(JSON.stringify({ type: "env.register", envId: profile.deviceId, name: profile.name,
    rootDir: "", platform: "android", arch: "arm64", capabilities: ["android-device"], executionKind: "native-device",
    connectionLease: lease, token: profile.envToken })));
  await registered;
  return ws;
}

async function waitForTlsConnection(origin: string, token: string, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await tlsRequest(origin, "/api/mobile/connection", "GET", undefined, token);
      if (response.status === 200) return response;
      lastError = new Error(`Unexpected status ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw lastError ?? new Error("Timed out waiting for mobile TLS connector");
}

async function openServerOnStateDir(stateDir: string) {
  const provider = fauxProvider({ provider: "openai", models: [{ id: "mobile-test" }] });
  provider.setResponses([() => fauxAssistantMessage([fauxText("已连接")])]);
  const models = createModels(); models.setProvider(provider.provider);
  const hub = await openTestHub({ models, providerId: "openai", config: { stateDir,
    host: "127.0.0.1", authToken: HUB_TEST_ADMIN_TOKEN, envTokens: {}, enableLocalEnv: false,
    workerEnvIds: [], memory: { enabled: false },
    model: { defaultProvider: "openai", defaultModel: "mobile-test", thinkingLevel: "off", baseUrl: "http://127.0.0.1:9/v1" } } });
  const server = await startKuloHubServer(hub, { host: "127.0.0.1", port: 0,
    mobileConnector: { binaryPath: executable, systemTailscaleOrigins: [], enableTailscale: false } });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await server.close();
    await hub.close();
  };
  cleanup.push(close);
  const request = (pathname: string, method = "GET", body?: unknown, token = HUB_TEST_ADMIN_TOKEN) => fetch(`${server.url}${pathname}`, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { hub, server, request, close };
}

// The Go binary is built by Kulo-mobile/tools/build_phase2.sh before this integration suite.
describe.skipIf(!fs.existsSync(executable))("real mobile TLS Hub integration", () => {
  it("binds a delegated Watch invitation to the authenticated iPhone and preserves ordinary invitation authority", async () => {
    const f = await fixture();
    const phone = await pairIphone(f);
    const android = JSON.parse((await tlsRequest(f.origin, "/api/mobile/pair", "POST", f.pairBody)).data) as MobilePairingProfile;
    const path = "/api/mobile/invitations";
    const watchRequest = { targetPlatform: "watchos", deviceNameHint: "Apple Watch", companionDeviceId: android.deviceId };
    expect((await f.request(path, "POST")).status).toBe(201);
    expect((await tlsRequest(f.origin, path, "POST", undefined, phone.clientToken)).status).toBe(403);
    for (const targetPlatform of ["ios", "android"]) {
      expect((await tlsRequest(f.origin, path, "POST", { targetPlatform }, phone.clientToken)).status).toBe(403);
    }
    expect((await f.request(path, "POST", watchRequest, phone.clientToken)).status).toBe(403);
    expect((await tlsRequest(f.origin, path, "POST", watchRequest, android.clientToken)).status).toBe(403);
    expect((await tlsRequest(f.origin, path, "POST", watchRequest, phone.clientToken, { origin: "https://other.example" })).status).toBe(403);
    expect((await tlsRequest(f.origin, `${path}?token=${encodeURIComponent(phone.clientToken)}`, "POST", watchRequest)).status).toBe(403);
    expect((await f.request(path, "POST", { ...watchRequest, companionDeviceId: android.deviceId })).status).toBe(400);
    expect((await f.request(path, "POST", { ...watchRequest, companionDeviceId: phone.deviceId })).status).toBe(201);

    const issuedAt = Date.now();
    const response = await tlsRequest(f.origin, path, "POST", watchRequest, phone.clientToken);
    expect(response.status).toBe(201);
    const issued = JSON.parse(response.data) as MobileInvitation;
    expect(issued.expiresAt - issuedAt).toBeGreaterThanOrEqual(5 * 60_000);
    expect(issued.expiresAt - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    const invite = issued.invitation!;
    expect(issued.companionDeviceId).toBe(phone.deviceId);
    expect(invite.companionDeviceId).toBe(phone.deviceId);
    const request = {
      invitationId: invite.invitationId, invitationToken: invite.invitationToken, attemptId: randomUUID(),
      installationId: randomUUID(), deviceName: "My Watch",
      info: { hostname: "watch", platform: "watchos", arch: "arm64_32", release: "12", cpu: "Watch", memoryBytes: 0, ips: [] },
    };
    const pair = (body: unknown) => tlsRequest(f.origin, "/api/mobile/pair", "POST", body);
    expect((await pair({ ...request, companionDeviceId: android.deviceId })).status).toBe(409);
    expect((await pair({ ...request, info: { ...request.info, platform: "android" } })).status).toBe(409);
    const paired = await pair(request);
    expect(paired.status).toBe(200);
    const watch = JSON.parse(paired.data) as MobilePairingProfile;
    expect(watch).toMatchObject({ deviceId: invite.deviceId, name: "My Watch", companionDeviceId: phone.deviceId,
      targetPlatform: "watchos", deviceNameHint: "Apple Watch", candidates: invite.candidates });
    expect(watch.clientToken !== phone.clientToken && watch.deviceId !== phone.deviceId).toBe(true);
    expect((await tlsRequest(f.origin, path, "POST", watchRequest, watch.clientToken)).status).toBe(403);
    expect((await tlsRequest(f.origin, "/api/mobile/connection/lease", "POST", {}, watch.clientToken)).status).toBe(403);
    const read = await tlsRequest(f.origin, "/api/mobile/connection", "GET", undefined, watch.clientToken);
    expect(JSON.parse(read.data)).toMatchObject({ targetPlatform: "watchos", companionDeviceId: phone.deviceId, candidates: invite.candidates });
    expect((await pair({ ...request, attemptId: randomUUID() })).status).toBe(409);
    expect((await pair({ ...request, companionDeviceId: phone.deviceId })).status).toBe(200);

    const envUrl = new URL("/ws/env", f.origin);
    envUrl.protocol = "wss:";
    for (const [profile, platform, capabilities, code] of [
      [watch, "android", ["android-device"], 4001], [android, "watchOS", [], 4002],
    ] as const) {
      const denied = new WebSocket(envUrl, { rejectUnauthorized: false });
      cleanup.push(() => denied.terminate());
      const closed = new Promise<number>((resolve, reject) => { denied.once("close", resolve); denied.once("error", reject); });
      denied.once("open", () => denied.send(JSON.stringify({ type: "env.register", envId: profile.deviceId, name: profile.name,
        rootDir: "", platform, arch: "arm64", executionKind: "native-device", capabilities, token: profile.envToken })));
      expect(await closed).toBe(code);
    }
    expect(f.hub.envManager.listEnvs().some((env) => env.id === watch.deviceId)).toBe(false);
  });

  it("keeps the advertised LAN port and TLS identity when the managed process restarts", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-mobile-restart-"));
    cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const upstream = http.createServer((_req, res) => res.end("test"));
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const address = upstream.address() as { port: number };
    const input = { stateDir: directory, hubId: "stable-mobile-hub", upstream: async () => `http://127.0.0.1:${address.port}`,
      options: { binaryPath: executable, enableTailscale: false, systemTailscaleOrigins: [] } };
    const first = new MobileConnector(input);
    cleanup.push(() => first.close());
    const before = await first.status();
    await first.close();
    const second = new MobileConnector(input);
    cleanup.push(() => second.close());
    const after = await second.status();
    expect(after.spkiSHA256).toBe(before.spkiSHA256);
    expect(new URL(after.candidates.find((entry) => entry.route === "lan")!.origin).port)
      .toBe(new URL(before.candidates.find((entry) => entry.route === "lan")!.origin).port);
  });

  it("pairs through managed TLS, recovers the same result, and keeps the public profile credential-free", async () => {
    const f = await fixture();
    expect((await f.request("/api/mobile/pair", "POST", f.pairBody, "")).status).toBe(403);
    const info = await tlsRequest(f.origin, "/api/mobile/info");
    expect(info.status).toBe(200);
    expect(JSON.parse(info.data)).toMatchObject({
      hubId: f.data.hubId, supportsPresence: true,
      capabilities: expect.arrayContaining(["push-v1", "presence-v1", "apple-health-v1"]),
    });
    const paired = await tlsRequest(f.origin, "/api/mobile/pair", "POST", f.pairBody);
    expect(paired.status).toBe(200);
    const profile = JSON.parse(paired.data) as MobilePairingProfile;
    expect(profile.clientToken !== profile.envToken && profile.clientToken.length > 32).toBe(true);
    const retry = await tlsRequest(f.origin, "/api/mobile/pair", "POST", f.pairBody);
    expect(retry.status).toBe(200);
    const recovered = JSON.parse(retry.data) as MobilePairingProfile;
    expect(recovered.deviceId === profile.deviceId && recovered.clientToken === profile.clientToken && recovered.envToken === profile.envToken).toBe(true);
    const wrong = await tlsRequest(f.origin, "/api/mobile/pair", "POST", { ...f.pairBody, attemptId: "5aac3ff4-3da5-4e89-bcfe-a9b3bcffce65" });
    expect(wrong.status).toBe(409);
    const publicResponse = await tlsRequest(f.origin, "/api/mobile/connection", "GET", undefined, profile.clientToken);
    expect(publicResponse.status).toBe(200);
    const publicProfile = JSON.parse(publicResponse.data) as MobilePublicProfile;
    expect(publicProfile.hubId).toBe(profile.hubId);
    expect(publicResponse.data.includes(profile.clientToken) || publicResponse.data.includes(profile.envToken)).toBe(false);
    expect((await tlsRequest(f.origin, "/api/mobile/connection", "GET", undefined, profile.envToken)).status).toBe(401);
    expect((await f.request(`/api/mobile/invitations/${f.invitation.id}`, "DELETE")).status).toBe(200);
    expect((await tlsRequest(f.origin, "/api/mobile/connection", "GET", undefined, profile.clientToken)).status).toBe(200);
  });

  it("probes both credential roles without replacing the active native Env, then blocks revoked credentials", async () => {
    const f = await fixture();
    const profile = JSON.parse((await tlsRequest(f.origin, "/api/mobile/pair", "POST", f.pairBody)).data) as MobilePairingProfile;
    const lease = JSON.parse((await tlsRequest(f.origin, "/api/mobile/connection/lease", "POST", {}, profile.clientToken)).data).lease as string;
    const env = await registeredEnv(f.origin, profile, lease);
    let activeClosed = false; env.once("close", () => { activeClosed = true; });
    for (const role of ["client", "env"] as const) {
      const url = new URL(`/ws/mobile-probe?role=${role}`, f.origin); url.protocol = "wss:";
      const ws = new WebSocket(url, { rejectUnauthorized: false, headers: { authorization: `Bearer ${role === "client" ? profile.clientToken : profile.envToken}` } });
      await new Promise<void>((resolve, reject) => {
        ws.once("error", reject);
        ws.once("open", () => ws.send("transport-nonce"));
        ws.once("message", (raw) => { if (raw.toString() === "transport-nonce") resolve(); else reject(new Error("Wrong probe echo")); });
      });
      ws.terminate();
    }
    const media = await tlsRequest(f.origin, "/api/mobile/probe/media", "GET", undefined, profile.clientToken);
    expect(media.status).toBe(200);
    expect(media.data).toBe("Kulo mobile transport media probe.\n".repeat(2048));
    expect(activeClosed).toBe(false);
    const descriptor = f.hub.envManager.listEnvs().find((entry) => entry.id === profile.deviceId)!;
    expect(descriptor.online && descriptor.executionKind === "native-device").toBe(true);
    expect(() => f.hub.envManager.createExecutionEnv(profile.deviceId, "/")).toThrow();
    expect((await f.request(`/api/devices/${profile.deviceId}`, "DELETE", { force: true })).status).toBe(200);
    expect((await tlsRequest(f.origin, "/api/mobile/connection", "GET", undefined, profile.clientToken)).status).toBe(401);
    expect((await tlsRequest(f.origin, "/api/mobile/pair", "POST", f.pairBody)).status).toBe(401);
  });

  it("automatically restores the mobile TLS connector after Hub restart and interconnection re-enable", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-mobile-autorestore-"));
    cleanup.push(() => fs.rmSync(stateDir, { force: true, recursive: true }));
    const first = await openServerOnStateDir(stateDir);
    expect((await first.request("/api/devices", "PATCH", { enabled: true })).status).toBe(200);
    const inviteRes = await first.request("/api/mobile/invitations", "POST", { name: "Android restart" });
    expect(inviteRes.status).toBe(201);
    const invitation = await inviteRes.json() as MobileInvitation;
    const data = JSON.parse(Buffer.from(new URL(invitation.qrValue).searchParams.get("data")!, "base64url").toString()) as MobileInvitationData;
    const origin = data.candidates.find((candidate) => candidate.route === "lan")!.origin;
    const pairBody = {
      invitationId: data.invitationId, invitationToken: data.invitationToken,
      installationId: "64d8485e-9091-4d4f-8a32-47d67fd899cc", attemptId: "5ad08ea7-a0e1-4932-a540-41fd965f039c",
      deviceName: "Android restart",
      info: { hostname: "test-android", platform: "android", arch: "arm64", release: "16", cpu: "", memoryBytes: 0, ips: [] },
    };
    const profile = JSON.parse((await tlsRequest(origin, "/api/mobile/pair", "POST", pairBody)).data) as MobilePairingProfile;
    await first.close();

    // Restart Hub on the same stateDir without opening any local pairing endpoint.
    const second = await openServerOnStateDir(stateDir);
    const restored = await waitForTlsConnection(origin, profile.clientToken);
    expect((JSON.parse(restored.data) as MobilePublicProfile).hubId).toBe(profile.hubId);
    const lease = JSON.parse((await tlsRequest(origin, "/api/mobile/connection/lease", "POST", {}, profile.clientToken)).data).lease as string;
    const env = await registeredEnv(origin, profile, lease);
    expect(second.hub.envManager.listEnvs().find((entry) => entry.id === profile.deviceId)?.online).toBe(true);
    env.terminate();

    // Disabling device interconnection stops the connector; re-enabling restores it automatically.
    expect((await second.request("/api/devices", "PATCH", { enabled: false })).status).toBe(200);
    await expect(tlsRequest(origin, "/api/mobile/connection", "GET", undefined, profile.clientToken)).rejects.toThrow();
    expect((await second.request("/api/devices", "PATCH", { enabled: true })).status).toBe(200);
    const reenabled = await waitForTlsConnection(origin, profile.clientToken);
    expect((JSON.parse(reenabled.data) as MobilePublicProfile).deviceId).toBe(profile.deviceId);
  });

  it("lets paired desktop peers manage mobile pairing while preserving mobile plaintext TLS enforcement", async () => {
    const f = await fixture();
    // 1. Pair mobile device via TLS, then verify plaintext HTTP /api/mobile/connection still enforces 403 mobile_tls_required
    const mobileProfile = JSON.parse((await tlsRequest(f.origin, "/api/mobile/pair", "POST", f.pairBody)).data) as MobilePairingProfile;
    const mobilePlaintext = await f.request("/api/mobile/connection", "GET", undefined, mobileProfile.clientToken);
    expect(mobilePlaintext.status).toBe(403);
    expect(await mobilePlaintext.json()).toMatchObject({ code: "mobile_tls_required" });
    // Mobile principal cannot issue new mobile invitations
    expect((await f.request("/api/mobile/invitations", "POST", { name: "Nested mobile" }, mobileProfile.clientToken)).status).toBe(403);

    // 2. Pair a desktop Peer via standard device invitation
    const desktopInviteRes = await f.request("/api/devices/invitations", "POST", { name: "MacBook Peer", hubUrl: "https://hub.example.test" });
    expect(desktopInviteRes.status).toBe(201);
    const desktopInvite = await desktopInviteRes.json() as { command: string };
    const inviteToken = /'([A-Za-z0-9_-]+)'$/.exec(desktopInvite.command)?.[1];
    expect(inviteToken).toBeTruthy();
    const desktopPairRes = await f.request("/api/devices/pair", "POST", {
      inviteToken,
      info: { hostname: "macbook-peer", platform: process.platform, arch: process.arch, release: "test", cpu: "test", memoryBytes: 1024, ips: [] },
    }, "");
    expect(desktopPairRes.status).toBe(200);
    const desktopPeer = await desktopPairRes.json() as { clientToken: string };

    // 3. Paired desktop Peer can read Hub mobile connection metadata, create and cancel mobile invitations
    const connRes = await f.request("/api/mobile/connection", "GET", undefined, desktopPeer.clientToken);
    expect(connRes.status).toBe(200);
    const connData = await connRes.json() as { hubId: string; tailscale?: unknown };
    expect(connData.hubId).toBe(f.data.hubId);
    expect(connData.tailscale).toBeDefined();

    const createdRes = await f.request("/api/mobile/invitations", "POST", { name: "Peer Invited Phone" }, desktopPeer.clientToken);
    expect(createdRes.status).toBe(201);
    const createdInvite = await createdRes.json() as MobileInvitation;
    expect(createdInvite.qrValue).toContain("data=");
    expect((await f.request(`/api/mobile/invitations/${createdInvite.id}`, "DELETE", undefined, desktopPeer.clientToken)).status).toBe(200);

    // 4. Proxied or query-token requests from desktop Peer remain forbidden (403)
    const proxiedConn = await fetch(`${f.server.url}/api/mobile/connection`, {
      headers: { authorization: `Bearer ${desktopPeer.clientToken}`, "x-forwarded-for": "203.0.113.5" },
    });
    expect(proxiedConn.status).toBe(403);
    const queryInvite = await fetch(`${f.server.url}/api/mobile/invitations?token=${encodeURIComponent(desktopPeer.clientToken)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Blocked Query Invite" }),
    });
    expect(queryInvite.status).toBe(403);
  });

  it("F-09: allows verified mobile connector TLS clients to act on/dismiss assistant items while blocking config mutations", async () => {
    const f = await fixture();
    const mobileProfile = JSON.parse((await tlsRequest(f.origin, "/api/mobile/pair", "POST", f.pairBody)).data) as MobilePairingProfile;
    const now = Date.now();
    await f.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      upsertAssistantCardInDoc(doc, {
        situationId: situationIdFromKey("lark:mobile-1"),
        situationKey: "lark:mobile-1",
        kind: "fyi",
        sourceApp: "com.electron.lark",
        sourceLabel: "飞书",
        title: "移动端待办提醒",
        summary: "测试移动端 connector 操作",
        now,
      });
      upsertAssistantCardInDoc(doc, {
        situationId: situationIdFromKey("lark:mobile-2"),
        situationKey: "lark:mobile-2",
        kind: "fyi",
        sourceApp: "com.electron.lark",
        sourceLabel: "飞书",
        title: "移动端批量已读提醒",
        summary: "测试移动端 connector 批量已读",
        now,
      });
    }, BACKGROUND_CONTEXT);
    const items = (await f.hub.getAssistantItemsSnapshot()).items;
    expect(items).toHaveLength(2);
    const first = items[0]!;
    const second = items[1]!;

    // Mobile client over TLS connector cannot mutate host connector config
    const cfgBlocked = await tlsRequest(f.origin, "/api/assistant/configure", "POST", { enabled: false }, mobileProfile.clientToken);
    expect(cfgBlocked.status).toBe(403);

    // Mobile client over TLS connector CAN execute item action and batch dismiss
    const actionRes = await tlsRequest(
      f.origin,
      `/api/assistant/items/${encodeURIComponent(first.id)}/action`,
      "POST",
      { expectedRevision: first.revision, action: "acknowledge" },
      mobileProfile.clientToken,
    );
    expect(actionRes.status).toBe(200);

    const dismissRes = await tlsRequest(
      f.origin,
      "/api/assistant/items/dismiss",
      "POST",
      { items: [{ id: second.id, expectedRevision: second.revision, expectedUpdatedAt: second.updatedAt }] },
      mobileProfile.clientToken,
    );
    expect(dismissRes.status).toBe(200);
  });

  it("enforces the fine-grained mobile HTTP permission matrix across TLS connector, plaintext, proxy, query-token, and origin boundaries", async () => {
    const f = await fixture();
    const mobileProfile = JSON.parse((await tlsRequest(f.origin, "/api/mobile/pair", "POST", f.pairBody)).data) as MobilePairingProfile;

    // Pair a second desktop peer so we can test rename/standby/remove from mobile
    const desktopInviteRes = await f.request("/api/devices/invitations", "POST", { name: "Desktop Peer", hubUrl: "https://hub.example.test" });
    expect(desktopInviteRes.status).toBe(201);
    const desktopInvite = await desktopInviteRes.json() as { command: string };
    const inviteToken = /'([A-Za-z0-9_-]+)'$/.exec(desktopInvite.command)?.[1];
    const desktopPairRes = await f.request("/api/devices/pair", "POST", {
      inviteToken,
      info: { hostname: "desktop-peer", platform: process.platform, arch: process.arch, release: "test", cpu: "test", memoryBytes: 1024, ips: [] },
    }, "");
    expect(desktopPairRes.status).toBe(200);
    const desktopPeer = await desktopPairRes.json() as { deviceId: string; clientToken: string };

    // 1. Capability flags via verified mobile TLS connector:
    //    /api/devices grants canManageHub=true, canManageStandby=false; /api/connections & /api/assistant keep canManageHub=false.
    const devRes = await tlsRequest(f.origin, "/api/devices", "GET", undefined, mobileProfile.clientToken);
    expect(devRes.status).toBe(200);
    expect(JSON.parse(devRes.data)).toMatchObject({ canManageHub: true, canManageStandby: false });
    const connRes = await tlsRequest(f.origin, "/api/connections", "GET", undefined, mobileProfile.clientToken);
    expect(connRes.status).toBe(200);
    expect(JSON.parse(connRes.data)).toMatchObject({ localHost: false, canManageHub: false });
    const asstRes = await tlsRequest(f.origin, "/api/assistant", "GET", undefined, mobileProfile.clientToken);
    expect(asstRes.status).toBe(200);
    expect(JSON.parse(asstRes.data)).toMatchObject({ localHost: false, canManageHub: false });

    // 2. Allowed mobile-delegated operations over verified TLS connector (Bearer):
    // Device rename
    const renameRes = await tlsRequest(f.origin, `/api/devices/${encodeURIComponent(desktopPeer.deviceId)}`, "PATCH", { name: "Renamed By Phone" }, mobileProfile.clientToken);
    expect(renameRes.status).toBe(200);
    expect(JSON.parse(renameRes.data).devices.find((d: { id: string }) => d.id === desktopPeer.deviceId)?.name).toBe("Renamed By Phone");

    // Computer peer invitation create + cancel
    const createPeerInvite = await tlsRequest(f.origin, "/api/devices/invitations", "POST", { name: "Laptop From Phone", hubUrl: "https://hub.example.test" }, mobileProfile.clientToken);
    expect(createPeerInvite.status).toBe(201);
    const peerInvId = (JSON.parse(createPeerInvite.data) as { id: string }).id;
    expect((await tlsRequest(f.origin, `/api/devices/invitations/${encodeURIComponent(peerInvId)}`, "DELETE", undefined, mobileProfile.clientToken)).status).toBe(200);

    // Built-in memory read / toggle / clear
    const memGet = await tlsRequest(f.origin, "/api/builtin-memory", "GET", undefined, mobileProfile.clientToken);
    expect(memGet.status).toBe(200);
    const memState = JSON.parse(memGet.data) as { enabled: boolean; revision: number; clearTargetEpoch: number };
    const memToggle = await tlsRequest(f.origin, "/api/builtin-memory/enabled", "POST", { enabled: !memState.enabled, expectedRevision: memState.revision }, mobileProfile.clientToken);
    expect(memToggle.status).toBe(200);
    const toggled = JSON.parse(memToggle.data) as { clearTargetEpoch: number };
    const memClear = await tlsRequest(f.origin, "/api/builtin-memory/clear", "POST", { confirm: true, expectedEpoch: toggled.clearTargetEpoch, operationId: "mobile-clear-1" }, mobileProfile.clientToken);
    expect(memClear.status).toBe(200);

    // Main conversation archive
    const topicsRes = await tlsRequest(f.origin, "/api/topics", "GET", undefined, mobileProfile.clientToken);
    expect(topicsRes.status).toBe(200);
    const rootTopic = (JSON.parse(topicsRes.data) as { items: Array<{ id: string; conversationId: number }> }).items.find((t) => t.id === "root");
    expect(rootTopic?.conversationId).toBeGreaterThan(0);
    const archiveRes = await tlsRequest(f.origin, "/api/topics/root/archive", "POST", { expectedConversationId: rootTopic!.conversationId }, mobileProfile.clientToken);
    expect(archiveRes.status).toBe(200);

    // Async SSH onboarding job endpoints are authorized for verified mobile peer
    const sshJobsList = await tlsRequest(f.origin, "/api/devices/ssh/jobs", "GET", undefined, mobileProfile.clientToken);
    expect(sshJobsList.status).toBe(200);
    expect(JSON.parse(sshJobsList.data)).toEqual({ jobs: [] });
    const sshJobMissingCred = await tlsRequest(
      f.origin,
      "/api/devices/ssh/jobs",
      "POST",
      { connectionId: "connection-11111111-2222-3333-4444-555555555555" },
      mobileProfile.clientToken,
    );
    expect(sshJobMissingCred.status).toBe(400);
    expect(JSON.parse(sshJobMissingCred.data)).toMatchObject({ code: "device_ssh_credential_ineligible" });

    // 3. Redlines & host-boundary endpoints MUST remain 403 for mobile even over verified TLS connector:
    // Global interconnection toggle (isHubLocalDisplay)
    expect((await tlsRequest(f.origin, "/api/devices", "PATCH", { enabled: false }, mobileProfile.clientToken)).status).toBe(403);
    // Role join / transition (isHubLocalDisplay)
    expect((await tlsRequest(f.origin, "/api/devices/join", "POST", { input: "http://192.0.2.1:7788" }, mobileProfile.clientToken)).status).toBe(403);
    // Mobile QR invitations & Tailscale login (assertDesktopOrHostOwner)
    const invBlocked = await tlsRequest(f.origin, "/api/mobile/invitations", "POST", { name: "Nested" }, mobileProfile.clientToken);
    expect(invBlocked.status).toBe(403);
    expect(JSON.parse(invBlocked.data)).toMatchObject({ code: "device_owner_control_required" });
    expect((await tlsRequest(f.origin, `/api/mobile/invitations/${f.invitation.id}`, "DELETE", undefined, mobileProfile.clientToken)).status).toBe(403);
    expect((await tlsRequest(f.origin, "/api/mobile/connection/login", "POST", {}, mobileProfile.clientToken)).status).toBe(403);
    // Standby & handover (canManageStandby=false)
    const standbyBlocked = await tlsRequest(f.origin, `/api/devices/${encodeURIComponent(desktopPeer.deviceId)}/standby`, "POST", { enabled: true }, mobileProfile.clientToken);
    expect(standbyBlocked.status).toBe(403);
    expect(JSON.parse(standbyBlocked.data)).toMatchObject({ code: "standby_local_control_required" });
    const handoverBlocked = await tlsRequest(f.origin, "/api/cluster/handover", "POST", { targetNodeId: desktopPeer.deviceId }, mobileProfile.clientToken);
    expect(handoverBlocked.status).toBe(403);
    expect(JSON.parse(handoverBlocked.data)).toMatchObject({ code: "handover_control_required" });
    // Cluster conflict notice dismissal (desktop/host owner only)
    expect((await tlsRequest(f.origin, "/api/devices/cluster-conflict-notice", "DELETE", undefined, mobileProfile.clientToken)).status).toBe(403);
    // Host-side assistant config / background model / spark / home-assistant / lark
    expect((await tlsRequest(f.origin, "/api/assistant/configure", "POST", { enabled: false }, mobileProfile.clientToken)).status).toBe(403);
    expect((await tlsRequest(f.origin, "/api/assistant/background-model", "GET", undefined, mobileProfile.clientToken)).status).toBe(403);
    expect((await tlsRequest(f.origin, "/api/assistant/spark", "POST", { enabled: false }, mobileProfile.clientToken)).status).toBe(403);
    expect((await tlsRequest(f.origin, "/api/assistant/home-assistant", "POST", { enabled: false }, mobileProfile.clientToken)).status).toBe(403);
    expect((await tlsRequest(f.origin, "/api/assistant/lark", "POST", { enabled: false }, mobileProfile.clientToken)).status).toBe(403);
    // Stdio & loopback MCP connections
    const stdioMcp = await tlsRequest(f.origin, "/api/connections", "POST", { kind: "mcp", name: "Local Cmd", mcpTransport: "stdio", mcpCommand: "echo", mcpArgs: ["hi"] }, mobileProfile.clientToken);
    expect(stdioMcp.status).toBe(403);
    expect(JSON.parse(stdioMcp.data)).toMatchObject({ code: "connection_mcp_local_host_required" });
    // Execution trust mode change
    const settingsSnap = JSON.parse((await tlsRequest(f.origin, "/api/settings", "GET", undefined, mobileProfile.clientToken)).data) as { blocks: { executor: { revision: number; value: Record<string, unknown> } } };
    const nextTrustMode = settingsSnap.blocks.executor.value.executionTrustMode === "trusted" ? "sandboxed" : "trusted";
    const trustBlocked = await tlsRequest(f.origin, "/api/settings/executor", "POST", {
      expectedRevision: settingsSnap.blocks.executor.revision,
      value: { ...settingsSnap.blocks.executor.value, executionTrustMode: nextTrustMode },
    }, mobileProfile.clientToken);
    expect(trustBlocked.status).toBe(403);
    // Local migration & macOS permission settings
    expect((await tlsRequest(f.origin, "/api/migration/scan", "POST", {}, mobileProfile.clientToken)).status).toBe(403);
    expect((await tlsRequest(f.origin, "/api/connections/permission-settings", "POST", { kind: "calendar" }, mobileProfile.clientToken)).status).toBe(403);

    // 4. Negative security invariants: plaintext bypass, query-token mutation, extra proxy header, and cross-site origin ALL rejected (403)
    const plaintextDevices = await f.request("/api/devices", "GET", undefined, mobileProfile.clientToken);
    expect(plaintextDevices.status).toBe(200);
    expect(await plaintextDevices.json()).toMatchObject({ canManageHub: false, canManageStandby: false });
    expect((await f.request(`/api/devices/${encodeURIComponent(desktopPeer.deviceId)}`, "PATCH", { name: "Plaintext Bypass" }, mobileProfile.clientToken)).status).toBe(403);
    expect((await f.request("/api/assistant/configure", "POST", { enabled: false }, mobileProfile.clientToken)).status).toBe(403);
    expect((await f.request("/api/builtin-memory", "GET", undefined, mobileProfile.clientToken)).status).toBe(403);
    expect((await f.request("/api/devices/ssh/jobs", "GET", undefined, mobileProfile.clientToken)).status).toBe(403);
    expect((await f.request("/api/devices/ssh/jobs", "POST", { connectionId: "connection-11111111-2222-3333-4444-555555555555" }, mobileProfile.clientToken)).status).toBe(403);
    // Query-token mutation over TLS connector -> 403
    const queryMutation = await tlsRequest(
      f.origin,
      `/api/devices/${encodeURIComponent(desktopPeer.deviceId)}?token=${encodeURIComponent(mobileProfile.clientToken)}`,
      "PATCH",
      { name: "Query Token Bypass" },
    );
    expect(queryMutation.status).toBe(403);
    // Extra proxy header (X-Real-IP not stripped by connector) -> 403
    const extraProxy = await tlsRequest(
      f.origin,
      `/api/devices/${encodeURIComponent(desktopPeer.deviceId)}`,
      "PATCH",
      { name: "Proxy Header Bypass" },
      mobileProfile.clientToken,
      { "x-real-ip": "203.0.113.99" },
    );
    expect(extraProxy.status).toBe(403);
    // Cross-site Origin / Sec-Fetch-Site -> 403
    const crossOrigin = await tlsRequest(
      f.origin,
      `/api/devices/${encodeURIComponent(desktopPeer.deviceId)}`,
      "PATCH",
      { name: "Cross Site Bypass" },
      mobileProfile.clientToken,
      { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    );
    expect(crossOrigin.status).toBe(403);

    // 5. Mobile CAN remove paired peer device (including standby hosts per product spec)
    const removeRes = await tlsRequest(f.origin, `/api/devices/${encodeURIComponent(desktopPeer.deviceId)}`, "DELETE", undefined, mobileProfile.clientToken);
    expect(removeRes.status).toBe(200);
  });

  it("enforces owner, paired mobile and iOS source permissions on push and Apple Health routes", async () => {
    const f = await fixture();
    const paired = await tlsRequest(f.origin, "/api/mobile/pair", "POST", f.pairBody);
    expect(paired.status).toBe(200);
    const android = JSON.parse(paired.data) as MobilePairingProfile;
    const ios = await pairIphone(f);
    const push = "/api/mobile/push", health = "/api/assistant/health";

    for (const [method, route, body] of [
      ["GET", push + "/config"], ["PUT", push + "/config", { enabled: false }], ["DELETE", push + "/config"],
      ["GET", health + "/config"], ["PUT", health + "/config", { enabled: true }],
      ["GET", health + "/status"], ["GET", health + "/summary"], ["DELETE", `${health}/sources/${ios.deviceId}`],
      ["POST", health + "/clear", { confirm: true, expectedClearEpoch: 0 }],
    ] as const) {
      for (const peer of [ios, android]) {
        const denied = await tlsRequest(f.origin, route, method, body, peer.clientToken);
        expect(denied.status, `${peer.name} ${method} ${route}`).toBe(403);
      }
      expect((await f.request(route, method, body)).status, `owner ${method} ${route}`).toBe(200);
    }

    const testPush = await f.request(push + "/test", "POST", {});
    expect(testPush.status).toBe(409);
    expect(await testPush.json()).toMatchObject({ code: "apns_not_configured" });
    for (const [peer, token] of [[ios, "01".repeat(32)], [android, "02".repeat(32)]] as const) {
      const registration = { environment: "sandbox", bundleId: "io.kulo.app", apnsToken: token };
      const activity = { environment: "sandbox", ticketId: "test-ticket", activityId: "test-activity", pushToken: token };
      for (const [method, route, body] of [
        ["POST", push + "/register", registration], ["GET", push + "/status"],
        ["POST", push + "/live-activity", activity], ["DELETE", push + "/live-activity/test-ticket"],
        ["DELETE", push + "/register"],
      ] as const) {
        expect((await f.request(route, method, body)).status, `owner ${method} ${route}`).toBe(403);
        const allowed = await tlsRequest(f.origin, route, method, body, peer.clientToken);
        expect(allowed.status, `${peer.name} ${method} ${route}`).toBe(200);
      }
      const testPush = await tlsRequest(f.origin, push + "/test", "POST", {}, peer.clientToken);
      expect(testPush.status).toBe(409);
      expect(JSON.parse(testPush.data)).toMatchObject({ code: "apns_not_configured" });
    }

    const batch = { sourceKind: "ios", batchId: randomUUID(), contentHash: "test-batch", clearEpoch: 1, syncedAt: Date.now() };
    for (const [method, route, body] of [
      ["GET", health + "/sync-state"], ["POST", health + "/ingest", batch], ["DELETE", health + "/self"],
    ] as const) {
      expect((await f.request(route, method, body)).status, `owner ${method} ${route}`).toBe(403);
      const denied = await tlsRequest(f.origin, route, method, body, android.clientToken);
      expect(denied.status, `Android ${method} ${route}`).toBe(403);
      expect(JSON.parse(denied.data)).toMatchObject({ error: "health_ios_source_required" });
      const allowed = await tlsRequest(f.origin, route, method, body, ios.clientToken);
      expect(allowed.status, `iOS ${method} ${route}`).toBe(200);
    }
  });

  it("revokes a removed iPhone's push registration and preserves its Health history until the owner deletes the source", async () => {
    const f = await fixture();
    const ios = await pairIphone(f);
    const push = "/api/mobile/push", health = "/api/assistant/health";
    const mobile = (route: string, method = "GET", body?: unknown) => tlsRequest(f.origin, route, method, body, ios.clientToken);
    const registered = await mobile(push + "/register", "POST", {
      apnsToken: "01".repeat(32), environment: "sandbox", bundleId: "io.kulo.app",
    });
    expect(registered.status).toBe(200);
    expect(JSON.parse(registered.data)).toMatchObject({ registered: true, deviceId: ios.deviceId });
    expect((await f.request(health + "/config", "PUT", { enabled: true })).status).toBe(200);
    const now = Date.now();
    const localDate = new Date(now).toISOString().slice(0, 10);
    const ingested = await mobile(health + "/ingest", "POST", {
      batchId: randomUUID(), contentHash: "steps-before-unpair", clearEpoch: 0, syncedAt: now, sourceKind: "ios",
      dailyMetrics: [{ metric: "steps", category: "activity", unit: "count", sum: 120, computedAt: now, localDate, timezone: "UTC" }],
    });
    expect(ingested.status).toBe(200);
    expect(JSON.parse(ingested.data)).toMatchObject({ accepted: { dailyMetrics: 1 } });

    expect((await f.request(`/api/devices/${ios.deviceId}`, "DELETE")).status).toBe(200);
    expect((await mobile(push + "/status")).status).toBe(401);
    expect((await mobile(health + "/sync-state")).status).toBe(401);
    expect(await (await f.request(push + "/config")).json()).toMatchObject({ registeredDevices: [] });
    expect(await (await f.request(health + "/status")).json()).toMatchObject({
      totalDays: 1, sources: [{ sourceDeviceId: ios.deviceId, sampleDays: 1 }],
    });
    expect(await (await f.request(health + "/summary?date=" + localDate)).json()).toMatchObject({
      dailyMetrics: [{ localDate, metric: "steps", sum: 120 }],
    });
    expect((await f.request(`${health}/sources/${ios.deviceId}`, "DELETE")).status).toBe(200);
    expect(await (await f.request(health + "/status")).json()).toMatchObject({ totalDays: 0, sources: [] });
  });

  it("identifies paired iOS devices with deviceKind='ios' and empty capabilities while preserving Android compatibility", async () => {
    const f = await fixture();
    // Pair Android device first
    const androidProfile = JSON.parse((await tlsRequest(f.origin, "/api/mobile/pair", "POST", f.pairBody)).data) as MobilePairingProfile;

    const iosProfile = await pairIphone(f);

    // Connect iOS env with platform: "ios", capabilities: []
    const iosLease = JSON.parse((await tlsRequest(f.origin, "/api/mobile/connection/lease", "POST", {}, iosProfile.clientToken)).data).lease as string;
    const envUrl = new URL("/ws/env", f.origin); envUrl.protocol = "wss:";
    const iosWs = new WebSocket(envUrl, { rejectUnauthorized: false });
    cleanup.push(() => { iosWs.terminate(); });
    const registered = new Promise<void>((resolve, reject) => {
      iosWs.once("error", reject);
      iosWs.on("message", (raw) => { if (JSON.parse(raw.toString()).type === "hub.registered") resolve(); });
    });
    iosWs.on("open", () => iosWs.send(JSON.stringify({
      type: "env.register",
      envId: iosProfile.deviceId,
      name: iosProfile.name,
      rootDir: "",
      platform: "ios",
      arch: "arm64",
      capabilities: [],
      executionKind: "native-device",
      connectionLease: iosLease,
      token: iosProfile.envToken,
    })));
    await registered;

    // Device list reports deviceKind="ios" for iPhone and deviceKind="android" for Android
    const listRes = await f.request("/api/devices", "GET");
    expect(listRes.status).toBe(200);
    const view = await listRes.json() as { devices: Array<{ id: string; deviceKind?: string; info?: { platform?: string; model?: string } }> };
    expect(view.devices.find((d) => d.id === iosProfile.deviceId)).toMatchObject({
      id: iosProfile.deviceId,
      deviceKind: "ios",
      info: expect.objectContaining({ platform: "ios", model: "iPhone17,1" }),
    });
    expect(view.devices.find((d) => d.id === androidProfile.deviceId)).toMatchObject({
      id: androidProfile.deviceId,
      deviceKind: "android",
    });
    expect(f.hub.envManager.getEnvDescriptor(iosProfile.deviceId)).toMatchObject({
      platform: "ios",
      executionKind: "native-device",
      capabilities: [],
      online: true,
    });
  });
});
