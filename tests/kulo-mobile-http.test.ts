import { randomUUID } from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantDoc, situationIdFromKey, upsertAssistantCardInDoc } from "@kulo/hub";
import type {
  DeviceInterconnectionView,
  MobileInvitation,
  MobileInvitationData,
  MobilePairingProfile,
  MobilePresenceResponse,
  MobilePublicProfile,
} from "@kulo/protocol";
import { MobileConnector } from "../packages/hub/src/mobile-connector.js";
import { HUB_TEST_ADMIN_TOKEN } from "./helpers/hub-auth.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { createMockHttpServer } from "./helpers/net-ws-harness.js";
import { registerCleanup, useTempDir, waitFor } from "./helpers/temp-env.js";
import { hasWatchTestConnector, openWatchTestHub } from "./helpers/watch-hub.js";

const BIN = fileURLToPath(new URL(
  `../packages/hub/native/kulo-connector-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`,
  import.meta.url,
));

const decodeInv = (inv: MobileInvitation): MobileInvitationData =>
  JSON.parse(Buffer.from(new URL(inv.qrValue).searchParams.get("data")!, "base64url").toString("utf8"));

const pairPayload = (
  data: MobileInvitationData,
  platform: string,
  deviceName: string,
  extra: Record<string, unknown> = {},
) => ({
  invitationId: data.invitationId,
  invitationToken: data.invitationToken,
  installationId: randomUUID(),
  attemptId: randomUUID(),
  deviceName,
  info: {
    hostname: `test-${platform}`,
    platform,
    arch: platform === "watchos" ? "arm64_32" : "arm64",
    release: "16",
    cpu: "",
    memoryBytes: 0,
    ips: [],
    ...extra,
  },
});

function tlsReq(
  origin: string,
  p: string,
  method = "GET",
  body?: unknown,
  token?: string,
  extra?: Record<string, string>,
) {
  return new Promise<{ status: number; data: string }>((resolve, reject) => {
    const req = https.request(new URL(p, origin), {
      method,
      rejectUnauthorized: false,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...extra,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode!, data: Buffer.concat(chunks).toString() }));
      res.on("error", reject);
    });
    req.setTimeout(8_000, () => req.destroy(new Error("Request timed out")));
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function openServer(stateDir?: string) {
  const dir = stateDir ?? useTempDir("kulo-mobile-http-");
  const f = await createHubFixture({
    prefix: "kulo-mobile-http-",
    enableLocalEnv: false,
    provider: "openai",
    modelId: "mobile-test",
    fallback: "已连接",
    config: {
      stateDir: dir,
      identityDir: path.join(dir, "identity"),
      workerEnvIds: [],
      model: {
        defaultProvider: "openai",
        defaultModel: "mobile-test",
        thinkingLevel: "off",
        baseUrl: "http://127.0.0.1:9/v1",
      },
    },
    http: { mobileConnector: { binaryPath: BIN, systemTailscaleOrigins: [], enableTailscale: false } },
  });
  return { ...f, api: f.api!, stateDir: dir };
}

async function openMobileFixture() {
  const f = await openServer();
  expect((await f.api.patch("/api/devices", { enabled: true })).status).toBe(200);
  const invRes = await f.api.post<MobileInvitation>("/api/mobile/invitations", { name: "Android test" });
  expect(invRes.status).toBe(201);
  const data = decodeInv(invRes.data);
  const origin = data.candidates.find((c) => c.route === "lan")!.origin;
  const pairBody = pairPayload(data, "android", "Android test");
  const tls = (p: string, m = "GET", b?: unknown, tok?: string, hdr?: Record<string, string>) =>
    tlsReq(origin, p, m, b, tok, hdr);
  const tlsJson = async <T>(p: string, m = "GET", b?: unknown, tok?: string, status = 200) => {
    const r = await tls(p, m, b, tok);
    expect(r.status, `${m} ${p}`).toBe(status);
    return JSON.parse(r.data) as T;
  };
  const pairIphone = async () => {
    const r = await f.api.post<MobileInvitation>("/api/mobile/invitations", { name: "iPhone 16 Pro" });
    expect(r.status).toBe(201);
    const body = pairPayload(decodeInv(r.data), "ios", "iPhone 16 Pro", {
      release: "18.3",
      cpu: "A18 Pro",
      model: "iPhone17,1",
    });
    return tlsJson<MobilePairingProfile>("/api/mobile/pair", "POST", body);
  };
  const pairDesktop = async () => {
    const r = await f.api.post<{ command: string }>("/api/devices/invitations", {
      name: "Desktop Peer",
      hubUrl: "https://hub.example.test",
    });
    const token = /'([A-Za-z0-9_-]+)'$/.exec(r.data.command)?.[1];
    expect(token).toBeTruthy();
    const pr = await f.api.post<{ deviceId: string; clientToken: string }>("/api/devices/pair", {
      inviteToken: token,
      info: {
        hostname: "desktop",
        platform: process.platform,
        arch: process.arch,
        release: "test",
        cpu: "test",
        memoryBytes: 1024,
        ips: [],
      },
    }, { token: null });
    expect(pr.status).toBe(200);
    return pr.data;
  };
  return { ...f, invitation: invRes.data, data, origin, pairBody, tls, tlsJson, pairIphone, pairDesktop };
}

async function openEnvWs(
  origin: string,
  p: MobilePairingProfile,
  lease: string,
  platform = "android",
  capabilities = ["android-device"],
) {
  const url = new URL("/ws/env", origin);
  url.protocol = "wss:";
  const ws = new WebSocket(url, { rejectUnauthorized: false });
  registerCleanup(() => ws.terminate());
  const ready = new Promise<void>((res, rej) => {
    ws.once("error", rej);
    ws.on("message", (raw) => {
      if (JSON.parse(raw.toString()).type === "hub.registered") res();
    });
  });
  ws.on("open", () => ws.send(JSON.stringify({
    type: "env.register",
    envId: p.deviceId,
    name: p.name,
    rootDir: "",
    platform,
    arch: "arm64",
    capabilities,
    executionKind: "native-device",
    connectionLease: lease,
    token: p.envToken,
  })));
  await ready;
  return ws;
}

describe.skipIf(!fs.existsSync(BIN))("real mobile TLS Hub integration", () => {
  it("enforces Watch invitations, TLS pairing, probes, deviceKind, and restart restore", async () => {
    const f = await openMobileFixture();
    const phone = await f.pairIphone();
    expect((await f.api.post("/api/mobile/pair", f.pairBody, { token: null })).status).toBe(403);
    expect(await f.tlsJson("/api/mobile/info")).toMatchObject({
      hubId: f.data.hubId,
      supportsPresence: true,
      capabilities: expect.arrayContaining(["push-v1", "presence-v1", "apple-health-v1"]),
    });
    const android = await f.tlsJson<MobilePairingProfile>("/api/mobile/pair", "POST", f.pairBody);
    expect(android.clientToken !== android.envToken && android.clientToken.length > 32).toBe(true);
    expect(await f.tlsJson("/api/mobile/pair", "POST", f.pairBody)).toMatchObject({
      deviceId: android.deviceId,
      clientToken: android.clientToken,
      envToken: android.envToken,
    });
    expect((await f.tls("/api/mobile/pair", "POST", { ...f.pairBody, attemptId: randomUUID() })).status).toBe(409);
    const pub = await f.tls("/api/mobile/connection", "GET", undefined, android.clientToken);
    expect(pub.status).toBe(200);
    expect((JSON.parse(pub.data) as MobilePublicProfile).hubId).toBe(android.hubId);
    expect(pub.data.includes(android.clientToken) || pub.data.includes(android.envToken)).toBe(false);
    expect((await f.tls("/api/mobile/connection", "GET", undefined, android.envToken)).status).toBe(401);
    expect((await f.api.del(`/api/mobile/invitations/${f.invitation.id}`)).status).toBe(200);
    expect((await f.tls("/api/mobile/connection", "GET", undefined, android.clientToken)).status).toBe(200);

    // Delegated Watch invitation authority & WS env rejection
    const invP = "/api/mobile/invitations";
    const watchReq = { targetPlatform: "watchos", deviceNameHint: "Apple Watch", companionDeviceId: android.deviceId };
    expect((await f.api.post(invP)).status).toBe(201);
    for (const [b, tok, hdr] of [
      [undefined, phone.clientToken, undefined],
      [{ targetPlatform: "ios" }, phone.clientToken, undefined],
      [{ targetPlatform: "android" }, phone.clientToken, undefined],
      [watchReq, android.clientToken, undefined],
      [watchReq, phone.clientToken, { origin: "https://other.example" }],
    ] as const) {
      expect((await f.tls(invP, "POST", b, tok, hdr)).status).toBe(403);
    }
    expect((await f.api.post(invP, watchReq, { token: phone.clientToken })).status).toBe(403);
    const qInv = `${invP}?token=${encodeURIComponent(phone.clientToken)}`;
    expect((await f.tls(qInv, "POST", watchReq)).status).toBe(403);
    expect((await f.api.post(invP, { ...watchReq, companionDeviceId: android.deviceId })).status).toBe(400);
    expect((await f.api.post(invP, { ...watchReq, companionDeviceId: phone.deviceId })).status).toBe(201);

    const t0 = Date.now();
    const issued = await f.tlsJson<MobileInvitation>(invP, "POST", watchReq, phone.clientToken, 201);
    expect(issued.expiresAt - t0).toBeGreaterThanOrEqual(5 * 60_000);
    expect(issued.expiresAt - Date.now()).toBeLessThanOrEqual(5 * 60_000);
    const inv = issued.invitation!;
    expect(issued.companionDeviceId).toBe(phone.deviceId);
    const wIn = pairPayload(inv, "watchos", "My Watch", { release: "12", cpu: "Watch" });
    expect((await f.tls("/api/mobile/pair", "POST", { ...wIn, companionDeviceId: android.deviceId })).status).toBe(409);
    const badPlat = { ...wIn, info: { ...wIn.info, platform: "android" } };
    expect((await f.tls("/api/mobile/pair", "POST", badPlat)).status).toBe(409);
    const watch = await f.tlsJson<MobilePairingProfile>("/api/mobile/pair", "POST", wIn);
    expect(watch).toMatchObject({
      deviceId: inv.deviceId,
      companionDeviceId: phone.deviceId,
      targetPlatform: "watchos",
      candidates: inv.candidates,
    });
    expect((await f.tls(invP, "POST", watchReq, watch.clientToken)).status).toBe(403);
    expect((await f.tls("/api/mobile/connection/lease", "POST", {}, watch.clientToken)).status).toBe(403);
    expect((await f.tls("/api/mobile/pair", "POST", { ...wIn, attemptId: randomUUID() })).status).toBe(409);
    expect((await f.tls("/api/mobile/pair", "POST", { ...wIn, companionDeviceId: phone.deviceId })).status).toBe(200);

    const envUrl = new URL("/ws/env", f.origin);
    envUrl.protocol = "wss:";
    for (const [prof, platform, caps, code] of [
      [watch, "android", ["android-device"], 4001],
      [android, "watchOS", [], 4002],
    ] as const) {
      const ws = new WebSocket(envUrl, { rejectUnauthorized: false });
      registerCleanup(() => ws.terminate());
      const closed = new Promise<number>((res, rej) => {
        ws.once("close", res);
        ws.once("error", rej);
      });
      ws.once("open", () => ws.send(JSON.stringify({
        type: "env.register", envId: prof.deviceId, name: prof.name, rootDir: "",
        platform, arch: "arm64", executionKind: "native-device", capabilities: caps, token: prof.envToken,
      })));
      expect(await closed).toBe(code);
    }
    expect(f.hub.envManager.listEnvs().some((e) => e.id === watch.deviceId)).toBe(false);

    // WS/media probes, iOS/Android deviceKind, revocation
    const aLease = (await f.tlsJson<{ lease: string }>("/api/mobile/connection/lease", "POST", {}, android.clientToken)).lease;
    const envWs = await openEnvWs(f.origin, android, aLease);
    let envClosed = false;
    envWs.once("close", () => { envClosed = true; });
    for (const role of ["client", "env"] as const) {
      const u = new URL(`/ws/mobile-probe?role=${role}`, f.origin);
      u.protocol = "wss:";
      const tok = role === "client" ? android.clientToken : android.envToken;
      const ws = new WebSocket(u, { rejectUnauthorized: false, headers: { authorization: `Bearer ${tok}` } });
      await new Promise<void>((res, rej) => {
        ws.once("error", rej);
        ws.once("open", () => ws.send("transport-nonce"));
        ws.once("message", (raw) => (raw.toString() === "transport-nonce" ? res() : rej(new Error("Wrong echo"))));
      });
      ws.terminate();
    }
    const media = await f.tls("/api/mobile/probe/media", "GET", undefined, android.clientToken);
    expect(media.data).toBe("Kulo mobile transport media probe.\n".repeat(2048));
    expect(envClosed).toBe(false);
    expect(() => f.hub.envManager.createExecutionEnv(android.deviceId, "/")).toThrow();

    const iLease = (await f.tlsJson<{ lease: string }>("/api/mobile/connection/lease", "POST", {}, phone.clientToken)).lease;
    await openEnvWs(f.origin, phone, iLease, "ios", []);
    const devView = (await f.api.get<{
      devices: Array<{ id: string; deviceKind?: string; info?: { model?: string } }>;
    }>("/api/devices")).data;
    expect(devView.devices.find((d) => d.id === phone.deviceId)).toMatchObject({
      deviceKind: "ios",
      info: expect.objectContaining({ model: "iPhone17,1" }),
    });
    expect(devView.devices.find((d) => d.id === android.deviceId)).toMatchObject({ deviceKind: "android" });
    expect(f.hub.envManager.getEnvDescriptor(phone.deviceId)).toMatchObject({
      platform: "ios", executionKind: "native-device", capabilities: [], online: true,
    });

    expect((await f.api.del(`/api/devices/${android.deviceId}`, { force: true })).status).toBe(200);
    expect((await f.tls("/api/mobile/connection", "GET", undefined, android.clientToken)).status).toBe(401);
    expect((await f.tls("/api/mobile/pair", "POST", f.pairBody)).status).toBe(401);

    // Connector restart identity + Hub auto-restore
    const connDir = useTempDir("kulo-mobile-restart-");
    const up = await createMockHttpServer({ "*": "test" });
    const connIn = {
      stateDir: connDir,
      hubId: "stable-mobile-hub",
      upstream: async () => up.url,
      options: { binaryPath: BIN, enableTailscale: false, systemTailscaleOrigins: [] },
    };
    const c1 = new MobileConnector(connIn);
    registerCleanup(() => c1.close());
    const before = await c1.status();
    await c1.close();
    const c2 = new MobileConnector(connIn);
    registerCleanup(() => c2.close());
    const after = await c2.status();
    expect(after.spkiSHA256).toBe(before.spkiSHA256);
    const portOf = (s: { candidates: Array<{ route: string; origin: string }> }) =>
      new URL(s.candidates.find((e) => e.route === "lan")!.origin).port;
    expect(portOf(after)).toBe(portOf(before));

    const sDir = useTempDir("kulo-mobile-autorestore-");
    const h1 = await openServer(sDir);
    await h1.api.patch("/api/devices", { enabled: true });
    const rInv = decodeInv((await h1.api.post<MobileInvitation>("/api/mobile/invitations", { name: "Android" })).data);
    const rOrigin = rInv.candidates.find((c) => c.route === "lan")!.origin;
    const pRes = await tlsReq(rOrigin, "/api/mobile/pair", "POST", pairPayload(rInv, "android", "Android"));
    const p = JSON.parse(pRes.data) as MobilePairingProfile;
    await h1.close();

    const h2 = await openServer(sDir);
    const waitConn = () => waitFor(async () => {
      const r = await tlsReq(rOrigin, "/api/mobile/connection", "GET", undefined, p.clientToken);
      return r.status === 200 ? r : false;
    }, { retryOnError: true, intervalMs: 100 });
    expect((JSON.parse((await waitConn()).data) as MobilePublicProfile).hubId).toBe(p.hubId);
    await h2.api.patch("/api/devices", { enabled: false });
    await expect(tlsReq(rOrigin, "/api/mobile/connection", "GET", undefined, p.clientToken)).rejects.toThrow();
    await h2.api.patch("/api/devices", { enabled: true });
    expect((JSON.parse((await waitConn()).data) as MobilePublicProfile).deviceId).toBe(p.deviceId);
  });

  it("enforces mobile, desktop-peer, assistant-item, push, and Apple Health HTTP boundaries", async () => {
    const f = await openMobileFixture();
    const android = await f.tlsJson<MobilePairingProfile>("/api/mobile/pair", "POST", f.pairBody);
    const ios = await f.pairIphone();
    const peer = await f.pairDesktop();
    const aTok = android.clientToken;
    const mob = (p: string, m = "GET", b?: unknown, h?: Record<string, string>) => f.tls(p, m, b, aTok, h);
    const peerP = `/api/devices/${encodeURIComponent(peer.deviceId)}`;

    expect((await f.api.get("/api/mobile/connection", { token: aTok })).data).toMatchObject({ code: "mobile_tls_required" });
    expect((await f.api.post("/api/mobile/invitations", { name: "Nested" }, { token: aTok })).status).toBe(403);
    expect((await f.api.get("/api/mobile/connection", { token: peer.clientToken })).data)
      .toMatchObject({ hubId: f.data.hubId, tailscale: expect.anything() });
    const pInvRes = await f.api.post<MobileInvitation>("/api/mobile/invitations", { name: "Peer Phone" }, { token: peer.clientToken });
    expect(pInvRes.data.qrValue).toContain("data=");
    expect((await f.api.del(`/api/mobile/invitations/${pInvRes.data.id}`, undefined, { token: peer.clientToken })).status).toBe(200);
    const fwdRes = await f.api.get("/api/mobile/connection", {
      token: peer.clientToken,
      headers: { "x-forwarded-for": "203.0.113.5" },
    });
    expect(fwdRes.status).toBe(403);
    const qPeer = `/api/mobile/invitations?token=${encodeURIComponent(peer.clientToken)}`;
    expect((await f.api.post(qPeer, { name: "Blocked" }, { token: null })).status).toBe(403);

    const now = Date.now();
    await f.hub.harness.commit(async (tx) => {
      const doc = await tx.doc(AssistantDoc);
      for (const n of [1, 2]) {
        upsertAssistantCardInDoc(doc, {
          situationId: situationIdFromKey(`lark:mobile-${n}`),
          situationKey: `lark:mobile-${n}`,
          kind: "fyi",
          sourceApp: "com.electron.lark",
          sourceLabel: "飞书",
          title: `提醒 ${n}`,
          summary: `测试 ${n}`,
          now,
        });
      }
    }, BACKGROUND_CONTEXT);
    const [it1, it2] = (await f.hub.getAssistantItemsSnapshot()).items;
    const actRes = await mob(`/api/assistant/items/${encodeURIComponent(it1!.id)}/action`, "POST", {
      expectedRevision: it1!.revision,
      action: "acknowledge",
    });
    expect(actRes.status).toBe(200);
    const disRes = await mob("/api/assistant/items/dismiss", "POST", {
      items: [{ id: it2!.id, expectedRevision: it2!.revision, expectedUpdatedAt: it2!.updatedAt }],
    });
    expect(disRes.status).toBe(200);

    expect(await f.tlsJson("/api/devices", "GET", undefined, aTok)).toMatchObject({ canManageHub: true, canManageStandby: false });
    expect(await f.tlsJson("/api/connections", "GET", undefined, aTok)).toMatchObject({ localHost: false, canManageHub: false });
    expect(await f.tlsJson("/api/assistant", "GET", undefined, aTok)).toMatchObject({ localHost: false, canManageHub: false });
    const ren = await f.tlsJson<{ devices: Array<{ id: string; name: string }> }>(peerP, "PATCH", { name: "Renamed" }, aTok);
    expect(ren.devices.find((d) => d.id === peer.deviceId)?.name).toBe("Renamed");

    const mobInv = await f.tlsJson<{ id: string }>(
      "/api/devices/invitations", "POST", { name: "Laptop", hubUrl: "https://hub.example.test" }, aTok, 201,
    );
    expect((await mob(`/api/devices/invitations/${encodeURIComponent(mobInv.id)}`, "DELETE")).status).toBe(200);
    const mem = await f.tlsJson<{ enabled: boolean; revision: number }>("/api/builtin-memory", "GET", undefined, aTok);
    const tog = await f.tlsJson<{ clearTargetEpoch: number }>(
      "/api/builtin-memory/enabled", "POST", { enabled: !mem.enabled, expectedRevision: mem.revision }, aTok,
    );
    const clr = await mob("/api/builtin-memory/clear", "POST", {
      confirm: true, expectedEpoch: tog.clearTargetEpoch, operationId: "mobile-clear-1",
    });
    expect(clr.status).toBe(200);

    const topics = await f.tlsJson<{ items: Array<{ id: string; conversationId: number }> }>("/api/topics", "GET", undefined, aTok);
    const rootTopic = topics.items.find((t) => t.id === "root")!;
    expect((await mob("/api/topics/root/archive", "POST", { expectedConversationId: rootTopic.conversationId })).status).toBe(200);
    expect(await f.tlsJson("/api/devices/ssh/jobs", "GET", undefined, aTok)).toEqual({ jobs: [] });
    const badConn = "connection-11111111-2222-3333-4444-555555555555";
    const sshMiss = await mob("/api/devices/ssh/jobs", "POST", { connectionId: badConn });
    expect(sshMiss.status).toBe(400);
    expect(JSON.parse(sshMiss.data)).toMatchObject({ code: "device_ssh_credential_ineligible" });

    const snap = await f.tlsJson<{
      blocks: { executor: { revision: number; value: Record<string, unknown> } };
    }>("/api/settings", "GET", undefined, aTok);
    const nextTrust = snap.blocks.executor.value.executionTrustMode === "trusted" ? "sandboxed" : "trusted";
    const stdioBody = { kind: "mcp", name: "Cmd", mcpTransport: "stdio", mcpCommand: "echo", mcpArgs: ["hi"] };
    const execBody = {
      expectedRevision: snap.blocks.executor.revision,
      value: { ...snap.blocks.executor.value, executionTrustMode: nextTrust },
    };
    const redlines: Array<[string, string, unknown?, string?]> = [
      ["PATCH", "/api/devices", { enabled: false }],
      ["POST", "/api/devices/join", { input: "http://192.0.2.1:7788" }],
      ["POST", "/api/mobile/invitations", { name: "Nested" }, "device_owner_control_required"],
      ["DELETE", `/api/mobile/invitations/${f.invitation.id}`],
      ["POST", "/api/mobile/connection/login", {}],
      ["POST", `${peerP}/standby`, { enabled: true }, "standby_local_control_required"],
      ["POST", "/api/cluster/handover", { targetNodeId: peer.deviceId }, "handover_control_required"],
      ["DELETE", "/api/devices/cluster-conflict-notice"],
      ["POST", "/api/assistant/configure", { enabled: false }],
      ["GET", "/api/assistant/background-model"],
      ["POST", "/api/assistant/spark", { enabled: false }],
      ["POST", "/api/assistant/home-assistant", { enabled: false }],
      ["POST", "/api/assistant/lark", { enabled: false }],
      ["POST", "/api/connections", stdioBody, "connection_mcp_local_host_required"],
      ["POST", "/api/settings/executor", execBody],
      ["POST", "/api/connections/permission-settings", { kind: "calendar" }],
    ];
    for (const [m, r, b, code] of redlines) {
      const res = await mob(r, m, b);
      expect(res.status, `${m} ${r}`).toBe(403);
      if (code) expect(JSON.parse(res.data)).toMatchObject({ code });
    }

    expect((await f.api.get("/api/devices", { token: aTok })).data).toMatchObject({ canManageHub: false, canManageStandby: false });
    for (const [m, r, b] of [
      ["PATCH", peerP, { name: "Plain" }],
      ["POST", "/api/assistant/configure", { enabled: false }],
      ["GET", "/api/builtin-memory", undefined],
      ["GET", "/api/devices/ssh/jobs", undefined],
      ["POST", "/api/devices/ssh/jobs", { connectionId: badConn }],
    ] as const) {
      expect((await f.api.request(m, r, { body: b, token: aTok })).status).toBe(403);
    }
    expect((await f.tls(`${peerP}?token=${encodeURIComponent(aTok)}`, "PATCH", { name: "Q" })).status).toBe(403);
    expect((await mob(peerP, "PATCH", { name: "P" }, { "x-real-ip": "203.0.113.99" })).status).toBe(403);
    const corsHdr = { origin: "https://evil.example", "sec-fetch-site": "cross-site" };
    expect((await mob(peerP, "PATCH", { name: "C" }, corsHdr)).status).toBe(403);
    expect((await mob(peerP, "DELETE")).status).toBe(200);

    // Push & Apple Health permission matrix + unpair retention
    const push = "/api/mobile/push";
    const health = "/api/assistant/health";
    for (const [m, r, b] of [
      ["GET", `${push}/config`], ["PUT", `${push}/config`, { pushRelayEnabled: false }],
      ["GET", `${health}/config`], ["PUT", `${health}/config`, { enabled: true }],
      ["GET", `${health}/status`], ["GET", `${health}/summary`], ["DELETE", `${health}/sources/${ios.deviceId}`],
    ] as const) {
      for (const dev of [ios, android]) expect((await f.tls(r, m, b, dev.clientToken)).status).toBe(403);
      expect((await f.api.request(m, r, { body: b })).status).toBe(200);
    }
    for (const dev of [ios, android]) {
      expect((await f.tls(`${health}/clear`, "POST", { confirm: true, expectedClearEpoch: 0 }, dev.clientToken)).status).toBe(403);
    }
    expect((await f.api.post(`${push}/test`, {})).data).toMatchObject({ code: "apns_not_configured" });

    for (const [dev, tok] of [[ios, "01".repeat(32)], [android, "02".repeat(32)]] as const) {
      const reg = { environment: "sandbox", bundleId: "io.kulo.app", apnsToken: tok };
      const act = { environment: "sandbox", ticketId: "test-ticket", activityId: "test-activity", pushToken: tok };
      for (const [m, r, b] of [
        ["POST", `${push}/register`, reg], ["GET", `${push}/status`], ["POST", `${push}/live-activity`, act],
        ["DELETE", `${push}/live-activity/test-ticket`], ["DELETE", `${push}/register`],
      ] as const) {
        expect((await f.api.request(m, r, { body: b })).status).toBe(403);
        expect((await f.tls(r, m, b, dev.clientToken)).status).toBe(200);
      }
      const pTest = await f.tls(`${push}/test`, "POST", {}, dev.clientToken);
      expect(JSON.parse(pTest.data)).toMatchObject({ code: "apns_not_configured" });
    }

    const batch = { sourceKind: "ios", batchId: randomUUID(), contentHash: "test-batch", clearEpoch: 0, syncedAt: now };
    for (const [m, r, b] of [
      ["GET", `${health}/sync-state`], ["POST", `${health}/ingest`, batch], ["DELETE", `${health}/self`],
    ] as const) {
      expect((await f.api.request(m, r, { body: b })).status).toBe(403);
      const denied = await f.tls(r, m, b, aTok);
      expect(denied.status).toBe(403);
      expect(JSON.parse(denied.data)).toMatchObject({ error: "health_ios_source_required" });
      expect((await f.tls(r, m, b, ios.clientToken)).status).toBe(200);
    }

    const iTok = ios.clientToken;
    const regIos = { apnsToken: "01".repeat(32), environment: "sandbox", bundleId: "io.kulo.app" };
    expect(await f.tlsJson(`${push}/register`, "POST", regIos, iTok)).toMatchObject({ registered: true, deviceId: ios.deviceId });
    const ingestAt = Date.now();
    const localDate = new Date(ingestAt).toISOString().slice(0, 10);
    const { clearEpoch } = (await f.tlsJson(`${health}/sync-state`, "GET", undefined, iTok)) as { clearEpoch: number };
    const metric = { metric: "steps", category: "activity", unit: "count", sum: 120, computedAt: ingestAt, localDate, timezone: "UTC" };
    const ingBody = { batchId: randomUUID(), contentHash: "steps-unpair", clearEpoch, syncedAt: ingestAt, sourceKind: "ios", dailyMetrics: [metric] };
    expect(await f.tlsJson(`${health}/ingest`, "POST", ingBody, iTok)).toMatchObject({ accepted: { dailyMetrics: 1 } });
    expect((await f.api.del(`/api/devices/${ios.deviceId}`)).status).toBe(200);
    expect((await f.tls(`${push}/status`, "GET", undefined, iTok)).status).toBe(401);
    expect((await f.tls(`${health}/sync-state`, "GET", undefined, iTok)).status).toBe(401);
    expect((await f.api.get(`${push}/config`)).data).toMatchObject({ registeredDevices: [] });
    expect((await f.api.get(`${health}/status`)).data).toMatchObject({
      totalDays: 1, sources: [{ sourceDeviceId: ios.deviceId, sampleDays: 1 }],
    });
    expect((await f.api.get(`${health}/summary?date=${localDate}`)).data).toMatchObject({
      dailyMetrics: [{ localDate, metric: "steps", sum: 120 }],
    });
    expect((await f.api.del(`${health}/sources/${ios.deviceId}`)).status).toBe(200);
    expect((await f.api.get(`${health}/status`)).data).toMatchObject({ totalDays: 0, sources: [] });
    expect((await f.api.post(`${health}/clear`, { confirm: true, expectedClearEpoch: 0 })).status).toBe(200);
  });
});

describe.skipIf(!hasWatchTestConnector)("Watch HTTPS presence and authorization", () => {
  it("tracks Watch presence, read cursors, REST lease renewal, and bearer/origin auth", async () => {
    const f = await openWatchTestHub();
    registerCleanup(f.close);
    const watchCard = async () => {
      const view = (await (await f.admin("/api/devices")).json()) as DeviceInterconnectionView;
      return view.devices.find((d) => d.id === f.watch.deviceId);
    };
    const report = async (data: unknown, token?: string) => {
      const r = await f.request("/api/mobile/presence", "POST", data, token);
      expect(r.status).toBe(200);
      return JSON.parse(r.data) as MobilePresenceResponse;
    };

    expect(await watchCard()).toMatchObject({ status: "offline", deviceKind: "watchos", companionDeviceId: f.phone.deviceId });
    const linked = { watchDeviceId: f.watch.deviceId, paired: true, appInstalled: true, reachable: true };
    await report({ watchLinkState: linked, presence: "background" }, f.phone.clientToken);
    expect(await watchCard()).toMatchObject({ status: "online", connectionMode: "companion-relay" });
    await report({ watchLinkState: { ...linked, reachable: false } }, f.phone.clientToken);
    expect(await watchCard()).toMatchObject({ status: "offline" });
    expect((await f.request("/api/topics")).status).toBe(200);
    expect(await watchCard()).toMatchObject({ status: "online" });
    expect(JSON.parse((await f.request("/api/tickets")).data)).toEqual(f.hub.getCurrentTicketBoard());
    const devRes = JSON.parse((await f.request("/api/devices")).data) as DeviceInterconnectionView;
    expect(devRes.canManagePublicAccess).toBe(false);

    const directRep = {
      presence: "foreground", visibleTopicId: "root", detachedDirect: true,
      transportRoute: "public", topicReadAt: { root: 123 },
    };
    expect(await report(directRep)).toEqual({ ok: true, topicReadAt: { root: 123 } });
    expect(await watchCard()).toMatchObject({ status: "online", connectionMode: "direct-public" });
    expect(await report({ visibleTopicId: null, topicReadAt: { root: 45, other: 678 } }, f.phone.clientToken))
      .toEqual({ ok: true, topicReadAt: { root: 123, other: 678 } });
    expect(await report({})).toEqual({ ok: true, topicReadAt: { root: 123, other: 678 } });
    expect(f.hub.envManager.listEnvs().some((e) => e.id === f.watch.deviceId)).toBe(false);

    for (const [url, method] of [
      ["/api/tickets", "GET"], ["/api/client/events", "GET"],
      ["/api/client/commands", "POST"], ["/api/mobile/presence", "POST"],
    ] as const) {
      const missing = await f.request(url, method, undefined, "");
      expect(missing.status).toBe(401);
      expect(JSON.parse(missing.data)).toMatchObject({
        code: "unauthorized", error: expect.any(String), message: expect.any(String), retryable: false,
      });
      expect((await f.admin(url, method)).status).toBe(403);
      const direct = new URL(url, f.server.url);
      direct.searchParams.set("token", f.watch.clientToken);
      expect((await fetch(direct, { method })).status).toBe(403);
    }
    const directRes = await fetch(new URL("/api/tickets", f.server.url), {
      headers: { Authorization: `Bearer ${f.watch.clientToken}` },
    });
    expect(directRes.status).toBe(200);
    const cmd = { type: "state.sync" };
    expect((await f.request("/api/client/commands", "POST", cmd, f.watch.envToken)).status).toBe(401);
    expect((await f.request("/api/client/commands", "POST", cmd, HUB_TEST_ADMIN_TOKEN)).status).toBe(401);
    const badOrigin = { Origin: "https://unrelated.invalid" };
    expect((await f.request("/api/client/commands", "POST", cmd, f.watch.clientToken, badOrigin)).status).toBe(403);
    const badIp = { "X-Real-IP": "192.0.2.1" };
    expect((await f.request("/api/tickets", "GET", undefined, f.watch.clientToken, badIp)).status).toBe(403);
    const badWatch = { watchLinkState: { watchDeviceId: "unrelated-watch", reachable: true } };
    expect((await f.request("/api/mobile/presence", "POST", badWatch, f.phone.clientToken)).status).toBe(403);
  });
});
