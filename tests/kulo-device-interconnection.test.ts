import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { UserEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import {
  collectDeviceSystemInfo, DeviceRoleTransitions, KuloEnvAgent,
  readPeerConfig, savePeerConfig, startDevicePeer,
} from "@kulo/env";
import {
  KuloStateDoc, startKuloHubServer,
  type KuloHub, type KuloHubConfigOverrides, type KuloHubServerOptions,
} from "@kulo/hub";
import {
  parseDeviceJoinInput, parseStandaloneDeviceInvitation,
  type ChatAttachment, type ChatDisplayItem, type ClientToHubMessage,
  type DeviceInterconnectionView, type DeviceInvitation, type DevicePeerConfig,
  type HubToClientMessage, type MessagePart, type SettingsAssistantContext,
  type UiActionInput, type UiActionReceipt, type UiCardInput, type UiCardSnapshot,
} from "@kulo/protocol";
import { ContentPublicationEntry, type ContentPublicationData } from "../packages/hub/src/ui-cards.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import {
  allToolResults, collectContextTools, createHubApiClient, createHubFixture,
  createScriptedModels, reportTurn, textTurn, toolTurn, type ScriptedFn,
} from "./helpers/hub-harness.js";
import { connectWsClient, createMockHttpServer } from "./helpers/net-ws-harness.js";
import { routeSettingsTitleRequests } from "./helpers/settings-title-provider.js";
import { registerCleanup, stubEnv, useTempDir, waitFor } from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
type ApiOpts = { token?: string | null; headers?: Record<string, string> };
const CTX = BACKGROUND_CONTEXT;
const NO_TOK: ApiOpts = { token: null };
const NODE_TOK = "kulo-rich-chat-node-test-token";
const IMG_KEY = "kulo-workflow-fixture-credential";
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgaPj/HwAEggJ/59habAAAAABJRU5ErkJggg==";
const PNG = Buffer.from(PNG_B64, "base64");
const SET_CTX: SettingsAssistantContext = { module: "capabilities", appearance: "light", hasUnsavedChanges: false, clientId: "capability-client" };
const NATIVE_WORKERS = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
const sysInfo = () => collectDeviceSystemInfo();
const parts = (msgs: Array<{ parts?: MessagePart[] }>): MessagePart[] => msgs.flatMap((m) => m.parts ?? []);
const wsUrl = (origin: string) => `${origin.replace(/^http/, "ws")}/ws/client`;
const waitClosed = (ws: WebSocket) => new Promise<void>((r) => ws.once("close", () => r()));
const catalog = (req: TranscriptContext) =>
  req.messages.flatMap((m) => m.role === "system" && m.sections?.kulo_skills ? [m.sections.kulo_skills] : []).at(-1) ?? "";

function lanOrigin(port: number): string {
  const ip = Object.values(os.networkInterfaces()).flat()
    .find((e) => e && !e.internal && e.family === "IPv4")?.address;
  if (!ip) throw new Error("Requires non-loopback IPv4 interface");
  return `http://${ip}:${port}`;
}

function uiForm(title = "Action"): UiCardInput {
  return {
    title, actions: [{ id: "submit", label: "Submit", kind: "submit" }],
    spec: {
      root: "card",
      elements: {
        card: { type: "Card", props: {}, children: ["name", "submit"] },
        name: { type: "TextField", props: { field: "name", label: "Name", required: true, maxLength: 30 } },
        submit: { type: "Button", props: { actionId: "submit", label: "Submit" } },
      },
    },
  };
}

function stubCleanEnv() {
  const exists = fs.existsSync;
  vi.spyOn(fs, "existsSync").mockImplementation((f) => path.basename(String(f)) === ".env" ? false : exists(f));
  stubEnv({
    KULO_AUTH_TOKEN: "", KULO_ENV_TOKENS: "", KULO_MODEL: "", KULO_DEFAULT_PROVIDER: "",
    KULO_API_KEY: "", OPENAI_API_KEY: "", KULO_HINDSIGHT_API_KEY: "",
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

async function mkHub(opts: {
  stateDir?: string; port?: number; bindHost?: string | false; enableLocalEnv?: boolean;
  envTokens?: Record<string, string>; memory?: KuloHubConfigOverrides["memory"];
  respond?: ScriptedFn; serverOpts?: KuloHubServerOptions; withTitleRouter?: boolean;
} = {}) {
  const dir = opts.stateDir ?? useTempDir("kulo-dev-");
  const scripted = createScriptedModels({
    modelId: "device-test-model", models: [{ id: "device-test-model", input: ["text", "image"] }],
    respond: opts.respond ?? (() => textTurn("hub-ack")),
  });
  if (opts.withTitleRouter) scripted.models.setProvider(routeSettingsTitleRequests(scripted.faux));
  const httpOpt: KuloHubServerOptions = {
    host: opts.bindHost === false ? undefined : (opts.bindHost ?? "0.0.0.0"),
    port: opts.port ?? 0, ...opts.serverOpts,
  };
  const fx = await createHubFixture({
    prefix: "kulo-dev-", models: scripted.models, modelId: "device-test-model",
    enableLocalEnv: opts.enableLocalEnv ?? false, http: httpOpt,
    config: {
      stateDir: dir, identityDir: path.join(dir, "identity"),
      localEnvRoot: path.join(dir, "workspace"),
      envTokens: opts.envTokens ?? {}, workerEnvIds: [], memory: opts.memory,
    },
  });
  const srv = fx.server!;
  const api = fx.api!;
  const origin = lanOrigin(srv.port);
  const devView = async (o?: ApiOpts) => (await api.get<DeviceInterconnectionView>("/api/devices", o)).data;
  const st = async (method: "GET" | "POST" | "PATCH" | "DELETE", p: string, body?: unknown, o?: ApiOpts) =>
    (await api.request(method, p, { ...o, body })).status;
  const enable = async (enabled = true, force = false) => {
    const r = await api.patch<DeviceInterconnectionView>("/api/devices", { enabled, force });
    expect(r.status).toBe(200);
    return r.data;
  };
  const invite = async (name = "laptop") => {
    const r = await api.post<DeviceInvitation>("/api/devices/invitations", { name, hubUrl: origin });
    expect(r.status).toBe(201);
    const token = /'([A-Za-z0-9_-]+)'$/.exec(r.data.command)![1]!;
    return { invitation: r.data, token };
  };
  const pair = async (name = "laptop") => {
    const inv = await invite(name);
    const info = { ...sysInfo(), hostname: "test-laptop", ips: ["10.23.0.8", "fd00::8"] };
    const rootDir = path.join(dir, `workspace-${inv.invitation.deviceId}`);
    const r = await api.post<DevicePeerConfig>("/api/devices/pair", { inviteToken: inv.token, info, rootDir }, NO_TOK);
    expect([r.status, r.data.rootDir]).toEqual([200, rootDir]);
    r.data.localPort = 0;
    return { ...inv, config: r.data, info };
  };
  const upload = async (name: string, text: string, o?: ApiOpts) =>
    (await api.post<{ attachment: ChatAttachment }>(
      "/api/uploads", { name, mimeType: "text/plain", dataBase64: Buffer.from(text).toString("base64") }, o,
    )).data.attachment;
  const wsCli = async (url = srv.clientWsUrl, token: string | undefined = ADMIN) => {
    const c = await connectWsClient<HubToClientMessage, ClientToHubMessage>(url, token ? { token } : undefined);
    const waitType = <T extends HubToClientMessage["type"]>(
      type: T, fn: (m: Extract<HubToClientMessage, { type: T }>) => boolean = () => true,
    ) => c.waitForJson<Extract<HubToClientMessage, { type: T }>>(
      (m) => m.type === type && fn(m as Extract<HubToClientMessage, { type: T }>),
    );
    return { ...c, waitType };
  };
  const settled = (topicId: string, pred: (v: Awaited<ReturnType<KuloHub["getTopicView"]>>) => boolean) =>
    waitFor(async () => {
      const v = await fx.hub.getTopicView(topicId);
      return !v.live.busy && pred(v) ? v : false;
    });
  return {
    dir, hub: fx.hub, srv, api, origin, scripted, devView, st,
    enable, invite, pair, upload, wsCli, settled, close: fx.close,
  };
}

function rejectedEnvReg(url: string, envId: string, token: string, rootDir: string) {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error("Revoked identity not rejected"));
    }, 3_000);
    ws.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    ws.once("open", () => ws.send(JSON.stringify({
      type: "env.register", envId, name: "old-env", platform: process.platform, arch: process.arch,
      rootDir, capabilities: ["fs", "bash"], token, info: sysInfo(),
    })));
    ws.once("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function wsUpgradeStatus(url: string, headers: Record<string, string> = {}) {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once("unexpected-response", (_r, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once("open", () => {
      ws.close();
      resolve(101);
    });
    ws.once("error", reject);
  });
}

async function seedTask(hub: KuloHub, envId: string, id = "T-SHARED", extra: Rec = {}) {
  await hub.harness.commit(async (tx) => {
    const doc = await tx.doc(KuloStateDoc);
    doc.tickets[id] = {
      id, commandId: `seed-${id}`, title: "共享任务", goal: "verify", scope: "test", role: "coder",
      status: "blocked", envId, workspaceDir: "/test/workspace",
      workerConversationId: Number(hub.rootConversation.id), runEpoch: 1,
      createdAt: Date.now(), updatedAt: Date.now(), ...extra,
    } as never;
  }, CTX);
}

describe("device interconnection onboarding, runtime & lifecycle", () => {
  it("handles chat invitations, owner/SSH authority, renaming, setup & pairing validation", async () => {
    const f = await mkHub({ bindHost: false });
    const route = "/api/devices/chat-invitations";
    const view = await f.devView();
    const copy = { hubId: view.hubId, enable: true };
    const preChecks: Array<["GET" | "POST", string, number, unknown?, ApiOpts?]> = [
      ["POST", route, 401, copy, NO_TOK],
      ["POST", route, 409, { ...copy, hubId: "other" }],
      ["POST", route, 409, { ...copy, enable: false }],
      ["POST", route, 403, copy, { headers: { "x-forwarded-for": "192.0.2.1" } }],
      ["POST", `${route}?token=${encodeURIComponent(ADMIN)}`, 403, copy, NO_TOK],
      ["GET", "/api/devices", 401, undefined, NO_TOK],
      ["POST", "/api/devices/invitations", 409, { hubUrl: f.origin }],
      ["GET", "/connect/install.sh", 403, undefined, NO_TOK],
      ["POST", "/api/devices/pair", 403, { inviteToken: "bad" }, NO_TOK],
    ];
    for (const [m, p, want, b, o] of preChecks) expect(await f.st(m, p, b, o)).toBe(want);
    const bef = await f.devView();
    expect([bef.enabled, bef.devices.length, bef.role, bef.hubName]).toEqual([false, 1, "hub", bef.devices[0]?.info?.hostname]);
    const ren = await f.api.patch("/api/devices/local", { name: "  工作主脑  " });
    expect([ren.status, (ren.data as DeviceInterconnectionView).hubName]).toEqual([200, "工作主脑"]);
    expect(await f.st("PATCH", "/api/devices/local", { name: "" })).toBe(400);
    const inv1 = await f.api.post<{ instruction: string; expiresAt: number }>(route, copy);
    expect([inv1.status, inv1.headers.get("cache-control")]).toEqual([201, "no-store"]);
    const p1 = parseStandaloneDeviceInvitation(inv1.data.instruction)!;
    expect([p1.hubId, p1.hubName, view.hubUrls.includes(p1.hubUrl), inv1.data.expiresAt > Date.now() + 9 * 60_000])
      .toEqual([view.hubId, "工作主脑", true, true]);
    await waitFor(() => f.srv.host === "0.0.0.0");
    for (const sc of ["install.sh", "install.ps1", "peer.mjs"]) {
      const r = await f.api.get<string>(`/connect/${sc}`, NO_TOK);
      expect([r.status, r.headers.get("cache-control"), r.text.length > 100]).toEqual([200, "no-store", true]);
    }
    const inv2 = await f.api.post<{ instruction: string }>(route, { ...copy, enable: false });
    expect(inv2.status).toBe(201);
    expect(parseStandaloneDeviceInvitation(inv2.data.instruction)?.inviteToken).not.toBe(p1.inviteToken);
    const pairBody = { inviteToken: p1.inviteToken, expectedHubId: p1.hubId, info: sysInfo() };
    const badHost = await f.api.post("/api/devices/pair", { ...pairBody, expectedHubId: "other" }, NO_TOK);
    expect([badHost.status, (badHost.data as { code: string }).code]).toEqual([401, "device_invitation_invalid"]);
    const paired = await f.api.post<DevicePeerConfig>("/api/devices/pair", pairBody, NO_TOK);
    expect(paired.status).toBe(200);
    const pTok = paired.data.clientToken;
    const pOpt = { token: pTok };
    const pView = await f.devView(pOpt);
    expect([pView.role, pView.hubName, pView.canManageHub, pView.canManageStandby]).toEqual(["joined", "工作主脑", true, true]);
    const prx = await f.devView({ token: pTok, headers: { "x-forwarded-for": "203.0.113.9" } });
    expect([prx.canManageHub, prx.canManageStandby]).toEqual([false, false]);
    const pi = await f.api.post<DeviceInvitation>("/api/devices/invitations", { name: "p", hubUrl: f.origin }, pOpt);
    expect(pi.status).toBe(201);
    const peerChecks: Array<["POST" | "PATCH" | "DELETE", string, number, unknown?, ApiOpts?]> = [
      ["POST", route, 201, copy, pOpt],
      ["POST", route, 403, copy, { token: pTok, headers: { "x-forwarded-for": "192.0.2.2" } }],
      ["POST", `${route}?token=${encodeURIComponent(pTok)}`, 403, copy, NO_TOK],
      ["POST", "/api/devices/pair", 401, pairBody, NO_TOK],
      ["DELETE", `/api/devices/invitations/${pi.data.id}`, 200, undefined, pOpt],
      ["DELETE", "/api/devices/cluster-conflict-notice", 200, undefined, pOpt],
      ["DELETE", "/api/devices/cluster-conflict-notice", 403, undefined, { token: pTok, headers: { forwarded: "for=192.0.2.10" } }],
      ["DELETE", `/api/devices/cluster-conflict-notice?token=${encodeURIComponent(pTok)}`, 403, undefined, NO_TOK],
      ["PATCH", "/api/devices", 403, { enabled: false }, pOpt],
      ["PATCH", "/api/devices/local", 200, { name: "共享主脑" }, pOpt],
    ];
    for (const [m, p, want, b, o] of peerChecks) expect(await f.st(m, p, b, o)).toBe(want);
    const { config: c2, token: t2, info: i2 } = await f.pair("headless");
    expect([c2.clientToken === c2.envToken, c2.clientToken === ADMIN]).toEqual([false, false]);
    const rawList = (await f.api.get("/api/devices")).text;
    for (const cred of [c2.clientToken, c2.envToken, ADMIN, t2]) expect(rawList).not.toContain(cred);
    const parsedList = JSON.parse(rawList) as DeviceInterconnectionView;
    expect(parsedList.devices.find((d) => d.id === c2.deviceId)?.info?.ips).toEqual(i2.ips);
    const qPath = `/api/devices?token=${encodeURIComponent(c2.clientToken)}`;
    const qView = (await f.api.get<DeviceInterconnectionView>(qPath, { token: "invalid-test-header" })).data;
    expect([qView.role, qView.currentDeviceId]).toEqual(["joined", c2.deviceId]);
    for (const [m, p, want, b, o] of [
      ["POST", "/api/devices/pair", 401, { inviteToken: t2, info: i2 }, NO_TOK],
      ["GET", "/api/topics", 401, undefined, { token: c2.envToken }],
      ["GET", "/api/topics", 200, undefined, { token: c2.clientToken }],
      ["PATCH", qPath, 403, { enabled: false }, { token: "invalid-test-header" }],
      ["PATCH", "/api/devices", 400, { enabled: "yes" }],
      ["POST", "/api/devices/pair", 400, [], NO_TOK],
    ] as const) expect(await f.st(m, p, b, o)).toBe(want);
    if (process.platform !== "win32") expect(fs.statSync(path.join(f.dir, "devices.json")).mode & 0o777).toBe(0o600);
    for (const hubUrl of ["http://127.0.0.1:7788", "http://localhost:7788", "ftp://example.com", "https://u:p@example.com", `${f.origin}/other`]) {
      expect(await f.st("POST", "/api/devices/invitations", { hubUrl })).toBe(400);
    }
    const vInv = await f.invite();
    expect(await f.st("POST", "/api/devices/pair", { inviteToken: vInv.token, info: { ips: "bad" } }, NO_TOK)).toBe(400);
    expect(await f.st("POST", "/api/devices/pair", { inviteToken: vInv.token, info: sysInfo() }, NO_TOK)).toBe(200);
    const can = await f.invite();
    expect(await f.st("DELETE", `/api/devices/invitations/${can.invitation.id}`)).toBe(200);
    expect(await f.st("POST", "/api/devices/pair", { inviteToken: can.token, info: sysInfo() }, NO_TOK)).toBe(401);
    const exp = await f.invite();
    const clk = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    try {
      expect(await f.st("POST", "/api/devices/pair", { inviteToken: exp.token, info: sysInfo() }, NO_TOK)).toBe(401);
    } finally {
      clk.mockRestore();
    }
    const afterVal = await f.devView();
    expect(afterVal.devices.some((d) => d.id === can.invitation.deviceId || d.id === exp.invitation.deviceId)).toBe(false);
    await f.close();
    const devPath = path.join(f.dir, "devices.json");
    const stored = JSON.parse(fs.readFileSync(devPath, "utf8")) as { devices: Array<{ id: string; kind: string }> };
    stored.devices.find((d) => d.id === c2.deviceId)!.kind = "ssh";
    fs.writeFileSync(devPath, JSON.stringify(stored, null, 2));
    const re = await mkHub({ stateDir: f.dir });
    const rView = await re.devView();
    expect([rView.hubName, rView.hubId]).toEqual(["共享主脑", view.hubId]);
    const sshV = await re.devView({ token: c2.clientToken });
    expect([sshV.canManageHub, sshV.canManageStandby]).toEqual([true, false]);
    for (const [p, b] of [
      [`/api/devices/${paired.data.deviceId}/standby`, { enabled: true }],
      ["/api/cluster/handover", { targetNodeId: paired.data.deviceId }],
      ["/api/mobile/invitations", { name: "Blocked" }],
    ] as const) expect(await re.st("POST", p, b, { token: c2.clientToken })).toBe(403);
  });

  it("syncs shared Hub chat/tasks over real peer runtime, revokes on delete & survives restart", async () => {
    const f = await mkHub();
    await f.enable();
    const { config } = await f.pair();
    const cfgFile = path.join(f.dir, "peer-config/connection.json");
    stubEnv({ KULO_PEER_CONFIG: cfgFile });
    const peer = await startDevicePeer(config, { port: 0 });
    registerCleanup(() => peer.close());
    await peer.ready;
    const pApi = createHubApiClient(peer.url, peer.authToken);

    const exec = f.hub.envManager.createExecutionEnv(config.deviceId, config.rootDir);
    const fn = path.join(config.rootDir, "through-pi-env.txt");
    expect((await exec.writeFile(fn, "written via Pi Env", CTX)).ok).toBe(true);
    const rd = await exec.readTextFile(fn, CTX);
    expect([rd.ok && rd.value, fs.readFileSync(fn, "utf8")]).toEqual(["written via Pi Env", "written via Pi Env"]);
    await seedTask(f.hub, config.deviceId);

    const [main, joined] = [await f.wsCli(), await f.wsCli(wsUrl(peer.url), peer.authToken)];
    const [mSnap, jSnap] = await Promise.all([main.waitType("hub.snapshot"), joined.waitType("hub.snapshot")]);
    expect([jSnap.topics, jSnap.tickets, jSnap.envs.some((e) => e.id === config.deviceId && e.online)])
      .toEqual([mSnap.topics, mSnap.tickets, true]);

    const cr = await pApi.post<{ id: string }>("/api/topics", { title: "peer-topic" });
    expect(cr.status).toBe(200);
    const tid = cr.data.id;
    await Promise.all([
      main.waitType("hub.topics", (m) => m.topics.some((t) => t.id === tid)),
      joined.waitType("hub.topics", (m) => m.topics.some((t) => t.id === tid)),
    ]);
    main.send({ type: "topic.select", topicId: tid, requestId: "s-m" });
    joined.send({ type: "topic.select", topicId: tid, requestId: "s-j" });
    await Promise.all([
      main.waitType("hub.messages", (m) => m.topicId === tid),
      joined.waitType("hub.messages", (m) => m.topicId === tid),
    ]);
    joined.send({ type: "chat.send", topicId: tid, content: "from-peer", requestId: "p-in" });
    const hasAns = (m: Extract<HubToClientMessage, { type: "hub.messages" }>) =>
      m.topicId === tid && m.messages.some((x) => x.role === "assistant" && x.text === "hub-ack");
    const [mA, pA] = await Promise.all([main.waitType("hub.messages", hasAns), joined.waitType("hub.messages", hasAns)]);
    expect([pA.messages, pA.messages.some((x) => x.role === "user" && x.text === "from-peer")])
      .toEqual([mA.messages, true]);
    joined.send({ type: "ticket.stop", ticketId: "T-SHARED", reason: "stop", commandId: "stop-peer" });
    const isStopped = (m: Extract<HubToClientMessage, { type: "hub.tickets" }>) =>
      m.tickets.some((t) => t.id === "T-SHARED" && t.status === "stopped");
    const [mT, pT] = await Promise.all([main.waitType("hub.tickets", isStopped), joined.waitType("hub.tickets", isStopped)]);
    expect(pT.tickets).toEqual(mT.tickets);
    expect((await pApi.get<{ items: Array<{ id: string }> }>("/api/topics")).data.items.some((t) => t.id === tid))
      .toBe(true);

    const closed = waitClosed(joined.ws);
    expect(await f.st("DELETE", `/api/devices/${config.deviceId}`)).toBe(200);
    await closed;
    await waitFor(() => !f.hub.envManager.listEnvs().some((e) => e.id === config.deviceId));
    expect([await f.st("GET", "/api/topics", undefined, { token: config.clientToken }), (await pApi.get("/api/topics")).status])
      .toEqual([401, 401]);
    expect(await rejectedEnvReg(f.srv.envWsUrl, config.deviceId, config.envToken, config.rootDir)).toBe(4001);
    expect(await f.st("DELETE", "/api/devices/local")).toBe(400);
    await peer.close();

    const { config: c2 } = await f.pair("pers");
    savePeerConfig(c2);
    if (process.platform !== "win32") expect(fs.statSync(cfgFile).mode & 0o777).toBe(0o600);
    const origId = (await f.devView()).hubId;
    const savedTopic = await f.hub.createTopic("kept-topic");
    const port = f.srv.port;
    await f.close();
    const re = await mkHub({ stateDir: f.dir, port });
    const p2 = await startDevicePeer(readPeerConfig()!, { port: 0 });
    registerCleanup(() => p2.close());
    await p2.ready;
    const j2 = await re.wsCli(wsUrl(p2.url), p2.authToken);
    expect((await j2.waitType("hub.snapshot")).topics.some((t) => t.id === savedTopic.id)).toBe(true);
    const rv = await re.devView();
    expect([rv.hubId, rv.devices.some((d) => d.id === c2.deviceId && d.status === "online")]).toEqual([origId, true]);
    const disc = waitClosed(j2.ws);
    await re.enable(false);
    await disc;
    expect(await re.st("GET", "/api/topics", undefined, { token: c2.clientToken })).toBe(401);
    expect((await re.devView()).devices.some((d) => d.id === c2.deviceId)).toBe(true);
    await re.enable(true);
    expect(await re.st("GET", "/api/topics", undefined, { token: c2.clientToken })).toBe(200);
    await waitFor(() => re.hub.envManager.listEnvs().some((e) => e.id === c2.deviceId && e.online));
  });

  it("handles legacy revocation, live rebinding, /api/devices/join, offline leave & role transitions", async () => {
    const legId = "legacy-test-node";
    const legTok = "legacy-test-execution-credential";
    const f1 = await mkHub({ envTokens: { [legId]: legTok } });
    const legRoot = path.join(f1.dir, "legacy-ws");
    const node = new KuloEnvAgent({
      hubUrl: f1.srv.envWsUrl, envId: legId, name: "old", rootDir: legRoot, authToken: legTok, reconnect: false,
    });
    registerCleanup(() => node.stop());
    await node.start();
    expect(f1.hub.envManager.listEnvs().some((e) => e.id === legId && e.online)).toBe(true);
    expect(await f1.st("DELETE", `/api/devices/${legId}`)).toBe(200);
    await waitFor(() => !f1.hub.envManager.listEnvs().some((e) => e.id === legId));
    expect(await rejectedEnvReg(f1.srv.envWsUrl, legId, legTok, legRoot)).toBe(4001);
    const savedDev = JSON.parse(fs.readFileSync(path.join(f1.dir, "devices.json"), "utf8")) as { revokedIds?: string[] };
    expect(savedDev.revokedIds).toContain(legId);
    const port1 = f1.srv.port;
    await node.stop();
    await f1.close();
    const re1 = await mkHub({ stateDir: f1.dir, port: port1, envTokens: { [legId]: legTok } });
    expect([
      re1.hub.config.envTokens[legId],
      await rejectedEnvReg(re1.srv.envWsUrl, legId, legTok, legRoot),
      re1.hub.envManager.listEnvs().some((e) => e.id === legId),
    ]).toEqual([legTok, 4001, false]);
    await re1.close();

    const fb = await mkHub({ bindHost: false });
    const pB = fb.srv.port;
    expect(fb.srv.host).toBe("127.0.0.1");
    const openPrev = () =>
      connectWsClient(`ws://127.0.0.1:${pB}/ws/computer-preview?topicId=root`, { token: ADMIN });
    let [cur, prev] = [await fb.wsCli(), await openPrev()];
    await cur.waitType("hub.snapshot");
    let devId: string | undefined;
    for (let cy = 0; cy < 2; cy++) {
      const c1 = Promise.all([waitClosed(cur.ws), waitClosed(prev.ws)]);
      await fb.enable(true);
      await waitFor(() => fb.srv.host === "0.0.0.0");
      await c1;
      expect([fb.srv.port, await fb.st("GET", "/api/topics")]).toEqual([pB, 200]);
      const [netC, netP] = [await fb.wsCli(), await openPrev()];
      await netC.waitType("hub.snapshot");
      if (!devId) devId = (await fb.pair()).config.deviceId;
      const nv = await fb.devView();
      expect([nv.enabled, nv.devices.some((d) => d.id === devId)]).toEqual([true, true]);
      const c2 = Promise.all([waitClosed(netC.ws), waitClosed(netP.ws)]);
      await fb.enable(false);
      await waitFor(() => fb.srv.host === "127.0.0.1");
      await c2;
      const sv = await fb.devView();
      expect([fb.srv.port, sv.enabled, sv.devices.some((d) => d.id === devId)]).toEqual([pB, false, true]);
      cur = await fb.wsCli();
      prev = await openPrev();
      await cur.waitType("hub.snapshot");
    }
    await fb.close();

    const host = await mkHub();
    await host.enable();
    const { invitation, token } = await host.invite("desk");
    for (const raw of [invitation.command, invitation.windowsCommand, invitation.agentInstructions, `${host.origin} ${token}`]) {
      expect(parseDeviceJoinInput(raw)).toEqual({ hubUrl: host.origin, inviteToken: token });
    }
    const selfSrv = await startKuloHubServer(host.hub, { host: "127.0.0.1", port: 0, onJoinPeer: () => {} });
    registerCleanup(() => selfSrv.close());
    expect((await createHubApiClient(selfSrv.url).post("/api/devices/join", { input: `${selfSrv.url} ${token}` })).status)
      .toBe(400);

    const cliDir = useTempDir("kulo-join-cli-");
    const peerCfg = path.join(cliDir, "peer/connection.json");
    const peerRoot = path.join(cliDir, "peer-workspace");
    let joinedCfg: DevicePeerConfig | undefined;
    const cliHub = await mkHub({
      stateDir: cliDir, bindHost: "127.0.0.1",
      serverOpts: { peerConfigPath: peerCfg, peerRootDir: peerRoot, onJoinPeer: (c) => { joinedCfg = c; } },
    });
    await seedTask(cliHub.hub, "local");
    const blk = await cliHub.api.post("/api/devices/join", { input: invitation.agentInstructions });
    expect([blk.status, (blk.data as { code: string }).code]).toEqual([409, "local_tasks_running"]);
    const invJ = await cliHub.api.post<{ id: string }>(
      "/api/devices/join", { input: `${host.origin} ${"unused-test-invite".repeat(2)}`, force: true },
    );
    expect(invJ.status).toBe(202);
    await waitFor(async () =>
      (await cliHub.api.get<{ status: string }>(`/api/devices/role-transition?id=${invJ.data.id}`)).data.status === "failed");
    expect((await cliHub.hub.getBoardSnapshot()).tickets.find((t) => t.id === "T-SHARED")?.status).toBe("blocked");
    const okJ = await cliHub.api.post<{ id: string; status: string }>(
      "/api/devices/join", { input: invitation.agentInstructions, force: true },
    );
    expect([okJ.status, okJ.data]).toEqual([202, expect.objectContaining({ targetRole: "joined", status: "switching" })]);
    await waitFor(() => Boolean(joinedCfg));
    expect((await cliHub.api.get(`/api/devices/role-transition?id=${okJ.data.id}`)).data)
      .toMatchObject({ id: okJ.data.id, status: "ready" });
    expect((await cliHub.hub.getBoardSnapshot()).tickets.find((t) => t.id === "T-SHARED")?.status).toBe("stopped");
    expect(readPeerConfig(peerCfg)).toMatchObject({ hubUrl: host.origin, deviceId: invitation.deviceId, rootDir: peerRoot });

    const [pDir, wDir] = [useTempDir("kulo-off-"), useTempDir("kulo-web-")];
    const offCfgPath = path.join(pDir, "connection.json");
    fs.writeFileSync(path.join(wDir, "index.html"), "<!doctype html><title>Offline Peer Shell</title>");
    const offCfg: DevicePeerConfig = {
      version: 1, hubUrl: "http://127.0.0.1:9", deviceId: "dev-off", name: "off",
      envToken: "e", clientToken: "c", rootDir: path.join(pDir, "ws"),
    };
    savePeerConfig(offCfg, offCfgPath);
    let left = false;
    const offPeer = await startDevicePeer(offCfg, {
      port: 0, configPath: offCfgPath, authToken: "local-tok", webDistDir: wDir,
      allowLeave: true, onLeave: () => { left = true; },
    });
    registerCleanup(() => offPeer.close());
    const offApi = createHubApiClient(offPeer.url, "local-tok");
    const html = await offApi.get("/", NO_TOK);
    expect([html.status, html.text.includes("Offline Peer Shell")]).toEqual([200, true]);
    expect((await offApi.get("/api/devices", NO_TOK)).status).toBe(401);
    const offV = await offApi.get<DeviceInterconnectionView>("/api/devices");
    expect([offV.status, offV.data.role, offV.data.canSwitchRole, offV.data.currentDeviceId, Boolean(offV.data.hubError)])
      .toEqual([200, "joined", true, "dev-off", true]);
    expect((await offApi.post("/api/devices/leave")).status).toBe(202);
    await waitFor(() => left);
    expect(readPeerConfig(offCfgPath)).toBeNull();

    const tDir = useTempDir("kulo-trans-");
    const tCfg = path.join(tDir, "peer/connection.json");
    const invT = (await host.invite()).invitation;
    const inpT = parseDeviceJoinInput(invT.agentInstructions);
    let failHub = false;
    const startHub = vi.fn(async () => {
      if (failHub) throw new Error("cannot start");
    });
    let pRes!: () => void;
    let pRej!: () => void;
    const startPeer = vi.fn(async () => ({
      ready: new Promise<void>((res, rej) => {
        pRes = res;
        pRej = () => rej(new Error("offline"));
      }),
    }));
    const roles = new DeviceRoleTransitions({ configPath: tCfg, rootDir: tDir, startPeer, startHub });
    const j1 = roles.join(inpT, async () => {}, "confirmed-action");
    const j1Done = j1.start();
    await vi.waitFor(() => expect(startPeer).toHaveBeenCalledOnce());
    expect([roles.lookup(j1.receipt.id)?.status, readPeerConfig(tCfg)]).toEqual(["switching", null]);
    const [staged] = fs.readdirSync(`${tCfg}.pending`);
    expect([fs.statSync(`${tCfg}.pending`).mode & 0o777, fs.statSync(path.join(`${tCfg}.pending`, staged!)).mode & 0o777])
      .toEqual([0o700, 0o600]);
    expect(() => roles.leave({} as DevicePeerConfig)).toThrow("正在切换");
    pRej();
    await j1Done;
    expect(j1.receipt).toMatchObject({ status: "failed", error: expect.stringContaining("已恢复本机独立运行") });
    expect([startHub.mock.calls.length, readPeerConfig(tCfg)]).toEqual([1, null]);

    const roles2 = new DeviceRoleTransitions({ configPath: tCfg, rootDir: tDir, startPeer, startHub });
    const retry = roles2.resumeJoin("confirmed-action", inpT.hubUrl, async () => {})!;
    const retryDone = retry.start();
    await vi.waitFor(() => expect(startPeer).toHaveBeenCalledTimes(2));
    pRes();
    await retryDone;
    const savedCfg = readPeerConfig(tCfg)!;
    expect([retry.receipt.status, savedCfg.deviceId, fs.readdirSync(`${tCfg}.pending`)])
      .toEqual(["ready", invT.deviceId, []]);

    failHub = true;
    const lv = roles2.leave(savedCfg);
    const lvDone = lv.start();
    await vi.waitFor(() => expect(startPeer).toHaveBeenCalledTimes(3));
    expect([lv.receipt.status, readPeerConfig(tCfg)?.deviceId]).toEqual(["switching", invT.deviceId]);
    pRes();
    await lvDone;
    expect(lv.receipt).toMatchObject({ status: "failed", error: expect.stringContaining("已恢复原设备连接") });
    expect(roles2.lookup(retry.receipt.id)?.status).toBe("ready");
    failHub = false;
    const lv2 = roles2.leave(savedCfg);
    await lv2.start();
    expect([lv2.receipt.status, readPeerConfig(tCfg)]).toEqual(["ready", null]);

    const [iA, iB] = [(await host.invite("A")).invitation, (await host.invite("B")).invitation];
    const rCfg = path.join(useTempDir("kulo-race-"), "peer/connection.json");
    const ops = [iA, iB].map((inv) => {
      const p = Promise.withResolvers<void>();
      const sp = vi.fn(async () => ({ ready: p.promise }));
      const sh = vi.fn(async () => {});
      const ch = new DeviceRoleTransitions({ configPath: rCfg, startPeer: sp, startHub: sh })
        .join(parseDeviceJoinInput(inv.agentInstructions), async () => {});
      return { ch, done: ch.start(), sp, sh, finish: () => p.resolve() };
    });
    await vi.waitFor(() => ops.forEach((o) => expect(o.sp).toHaveBeenCalledOnce()));
    ops[0]!.finish();
    await ops[0]!.done;
    ops[1]!.finish();
    await ops[1]!.done;
    expect([ops[0]!.ch.receipt.status, ops[1]!.ch.receipt.status, ops[1]!.sh.mock.calls.length, readPeerConfig(rCfg)?.deviceId])
      .toEqual(["ready", "failed", 1, iA.deviceId]);
  });
});

describe("rich chat through real Hub and HTTP/WS", () => {
  it("paginates mixed history without overlap, refreshes submitted cards & validates query/auth", async () => {
    stubCleanEnv();
    const f = await mkHub({ bindHost: "127.0.0.1", enableLocalEnv: true, envTokens: { "rich-chat-node": NODE_TOK } });
    const other = await f.hub.createTopic("other");
    const expectedIds: number[] = [];
    const asset = f.hub.uploads.saveUpload({
      name: "history.txt", mimeType: "text/plain", bytes: Buffer.from("history"), ownerId: "local",
    });
    f.hub.uploads.bindAttachments([asset], `conversation:${Number(f.hub.rootConversation.id)}`, "local");
    const append = async (from: number, to: number) => {
      const ids = await f.hub.harness.commit(async (tx) => {
        const out: number[] = [];
        for (let i = from; i < to; i++) {
          const part: MessagePart = i === 91
            ? { partId: `h-${i}`, type: "code", code: "const history = true;", language: "ts" }
            : i === 151 ? { partId: `h-${i}`, type: "file", assetId: asset.id }
            : { partId: `h-${i}`, type: "markdown", text: `h-${i}` };
          const data = { parts: [part], fallbackText: `h-${i}` } as ContentPublicationData & JsonObject;
          out.push(Number((await tx.appendEntry(ContentPublicationEntry, f.hub.rootConversation.id, { data })).id));
        }
        return out;
      }, CTX);
      expectedIds.push(...ids);
    };
    await append(0, 5);
    const card = await f.hub.uiCards.show(
      uiForm("History"), { conversationId: Number(f.hub.rootConversation.id), callId: "hc", topicId: "root" },
    );
    expectedIds.push(card.sourceEntryId!);
    await append(5, 135);
    const oc = await f.hub.harness.conversation(other.conversationId as ConversationId, CTX);
    const oData = {
      parts: [{ partId: "o", type: "markdown", text: "other-topic-only" }], fallbackText: "other-topic-only",
    } as ContentPublicationData & JsonObject;
    await f.hub.harness.commit((tx) => tx.appendEntry(ContentPublicationEntry, oc!.id, { data: oData }), CTX);
    await append(135, 270);

    const ws = await f.wsCli();
    const snap = await ws.waitType("hub.snapshot");
    expect(snap.historyBefore).toBeGreaterThan(card.sourceEntryId!);
    expect(snap.messages.some((m) => m.id === card.sourceEntryId)).toBe(false);
    ws.send({ type: "topic.select", topicId: "root", requestId: "hs" });
    expect((await ws.waitType("hub.messages")).historyBefore).toBe(snap.historyBefore);

    type Page = { messages: ChatDisplayItem[]; hasMore: boolean; beforeEntryId?: number };
    const all = [...snap.messages];
    let before = snap.historyBefore!;
    let [pages, oldCardUrl] = [0, ""];
    for (; pages < 10; pages++) {
      const pUrl = `/api/topics/root/messages?before=${before}`;
      const r = await f.api.get<Page>(pUrl);
      expect(r.status).toBe(200);
      const ids = r.data.messages.map((m) => m.id);
      expect([ids, ids.every((id) => id < before), r.data.messages.length <= 120])
        .toEqual([[...ids].sort((a, b) => a - b), true, true]);
      if (parts(r.data.messages).some((p) => p.type === "ui" && p.cardId === card.cardId)) {
        oldCardUrl = pUrl;
        expect(parts(r.data.messages).find((p) => p.type === "ui"))
          .toMatchObject({ card: { status: "ready", revision: 1 } });
      }
      all.unshift(...r.data.messages);
      if (!r.data.hasMore) {
        expect(r.data.beforeEntryId).toBeUndefined();
        break;
      }
      expect(r.data.beforeEntryId!).toBeLessThan(before);
      before = r.data.beforeEntryId!;
    }
    expect(pages >= 1 && pages < 10).toBe(true);
    const ids = all.map((m) => m.id);
    expect([ids, new Set(ids).size, JSON.stringify(all).includes("other-topic-only")])
      .toEqual([expectedIds, ids.length, false]);
    expect(parts(all).find((p) => p.type === "code")).toMatchObject({ code: "const history = true;" });
    expect(parts(all).find((p) => p.type === "file")).toMatchObject({ asset });

    const inp: UiActionInput = {
      cardId: card.cardId, revision: 1, actionId: card.actions[0]!.id, values: { name: "sub" }, commandId: "sub-old",
    };
    const subR = await f.api.post<UiActionReceipt>(`/api/ui/cards/${card.cardId}/actions`, inp);
    expect(subR.status).toBe(200);
    const refPage = await f.api.get<Page>(oldCardUrl);
    expect(parts(refPage.data.messages).find((p) => p.type === "ui"))
      .toMatchObject({ card: { ...subR.data.card, status: "submitted", committedState: inp.values } });
    for (const bad of ["", "0", "-1", "1.5", "NaN", "Infinity", "9007199254740992", "1%3Bdrop"]) {
      expect(await f.st("GET", `/api/topics/root/messages?before=${bad}`)).toBe(400);
    }
    expect(await f.st("GET", "/api/topics/root/messages")).toBe(400);
    for (const tok of [null, NODE_TOK]) {
      expect(await f.st("GET", `/api/topics/root/messages?before=${snap.historyBefore}`, undefined, { token: tok }))
        .toBe(401);
    }
    const beg = await f.api.get("/api/topics/root/messages?before=1");
    expect([beg.status, beg.data])
      .toEqual([200, { conversationId: Number(f.hub.rootConversation.id), messages: [], hasMore: false }]);
  });

  it.each(["root", "topic"] as const)(
    "handles device-invite card, UI card CAS & grouped attachments in %s across reload",
    async (target) => {
      stubCleanEnv();
      const f = await mkHub({ bindHost: "127.0.0.1", enableLocalEnv: true });
      const topic = target === "root"
        ? { id: "root", conversationId: Number(f.hub.rootConversation.id) }
        : await f.hub.createTopic("sub");
      const priv = "private-test-device-label";
      if (target === "topic") {
        f.hub.connectionManager.rememberSecrets([priv]);
        expect(await f.st("PATCH", "/api/devices/local", { name: `room ${priv}` })).toBe(200);
      }
      const bef = await f.devView();
      f.scripted.setHandlers({
        fallback: [
          () => toolTurn("tool_search", { query: "kulo_device_invite", limit: 3 }),
          (ctx) => {
            expect(collectContextTools(ctx).has("kulo_device_invite")).toBe(true);
            return toolTurn("kulo_device_invite");
          },
          (ctx) => {
            expect(allToolResults(ctx, "kulo_device_invite")[0])
              .toMatchObject({ content: [{ type: "text", text: '{"status":"shown"}' }] });
            return textTurn("copied");
          },
        ],
      });
      await f.hub.sendUserMessage("invite", { topicId: topic.id });
      const invDone = await f.settled(topic.id, (v) => v.messages.some((m) => m.text === "copied"));
      const invCard = parts(invDone.messages).find((p) => p.type === "device-invitation");
      expect(invCard).toEqual({
        type: "device-invitation", partId: expect.any(String),
        hubId: bef.hubId, hubName: f.hub.connectionManager.redact(bef.hubName),
      });
      expect(JSON.stringify(invDone.messages)).not.toContain(priv);
      expect((await f.devView()).enabled).toBe(bef.enabled);

      const vis: string[][] = [];
      let shown!: UiCardSnapshot;
      f.scripted.setHandlers({
        fallback: [
          (ctx) => {
            vis.push([...collectContextTools(ctx)]);
            return toolTurn("kulo_ui_show", uiForm() as unknown as Rec);
          },
          async (ctx) => {
            vis.push([...collectContextTools(ctx)]);
            shown = (await f.hub.uiCards.snapshot(topic.conversationId))[0]!;
            return toolTurn("kulo_ui_update", { card_id: shown.cardId, revision: shown.revision, ...uiForm("Updated") });
          },
          () => textTurn("choose"),
        ],
      });
      const ws = await f.wsCli();
      await ws.waitType("hub.snapshot");
      ws.send({ type: "chat.send", topicId: topic.id, content: "card", requestId: "cc" });
      await ws.waitType("hub.ack", (m) => m.requestId === "cc");
      const init = await f.settled(topic.id, (v) => parts(v.messages).some((p) => p.type === "ui" && p.card?.revision === 2));
      expect(vis[0]).toEqual(expect.arrayContaining(["kulo_ui_show", "tool_search"]));
      expect(vis[1]).toEqual(expect.arrayContaining(["kulo_ui_show", "kulo_ui_update"]));
      const uiParts = parts(init.messages).filter((p): p is Extract<MessagePart, { type: "ui" }> => p.type === "ui");
      const card = uiParts[0]!.card!;
      expect([uiParts.length, card.title, card.revision, card.originConversationId])
        .toEqual([1, "Updated", 2, topic.conversationId]);
      let actCalls = 0;
      f.scripted.setHandlers({
        fallback: (ctx) => {
          actCalls++;
          expect(JSON.stringify(ctx.messages)).toContain("from-card");
          return textTurn("continued");
        },
      });
      const actUrl = `/api/ui/cards/${card.cardId}/actions`;
      const actIn: UiActionInput = {
        cardId: card.cardId, revision: 2, actionId: card.actions[0]!.id,
        values: { name: "from-card" }, commandId: "ui-cmd",
      };
      expect(await f.st("POST", actUrl, { ...actIn, originConversationId: topic.conversationId + 1000 })).toBe(400);
      const actR = await f.api.post<UiActionReceipt>(actUrl, actIn);
      expect([actR.status, actR.data.status, actR.data.revision]).toEqual([200, "submitted", 3]);
      const afterAct = await f.settled(topic.id, (v) =>
        v.messages.some((m) => m.text.includes("continued"))
        && parts(v.messages).some((p) => p.type === "ui" && p.card?.status === "submitted"));
      expect(afterAct.messages.some((m) => m.text.startsWith('{"type":"kulo.ui.action"'))).toBe(false);
      expect((await f.api.post(actUrl, actIn)).data).toMatchObject({ ...actR.data, deduplicated: true });
      expect(actCalls).toBe(1);
      const conf = await f.api.post(actUrl, { ...actIn, commandId: "stale" });
      expect([conf.status, (conf.data as { code: string }).code]).toEqual([409, "ui_revision_conflict"]);
      expect((await f.api.get(`/api/ui/cards/${card.cardId}`)).data).toEqual({ card: actR.data.card });

      const wsDir = path.join(f.dir, "workspace");
      fs.writeFileSync(path.join(wsDir, "first.txt"), "first");
      fs.writeFileSync(path.join(wsDir, "second.txt"), "second");
      const pend = Promise.withResolvers<void>();
      registerCleanup(() => pend.resolve());
      f.scripted.setHandlers({
        fallback: [
          () => toolTurn("tool_search", { query: "kulo_publish_asset", limit: 3 }),
          () => fauxAssistantMessage([
            fauxToolCall("kulo_publish_asset", { path: "first.txt", caption: "one" }),
            fauxToolCall("kulo_publish_asset", { path: "second.txt", caption: "two" }),
          ], { stopReason: "toolUse" }),
          async () => {
            await pend.promise;
            return textTurn("sent-files");
          },
        ],
      });
      await f.hub.sendUserMessage("files", { topicId: topic.id });
      let respId = 0;
      let pubIds: number[] = [];
      try {
        await waitFor(async () => {
          const v = await f.hub.getTopicView(topic.id);
          const ps = v.messages.filter((m) => m.parts?.some((p) => p.type === "file"));
          if (ps.length !== 2) return false;
          respId = v.messages.findLast((m) => m.role === "user")!.id;
          pubIds = ps.map((m) => m.id);
          expect(ps.map((m) => m.responseId)).toEqual([respId, respId]);
          expect(v.live).toMatchObject({ busy: true, responseId: respId });
          return true;
        });
      } finally {
        pend.resolve();
      }
      const done = await f.settled(topic.id, (v) => v.messages.some((m) => m.text === "sent-files"));
      expect(parts(done.messages).filter((p) => p.type === "file").map((p) => p.caption)).toEqual(["one", "two"]);
      const hist = await f.hub.getTopicHistory(topic.id, done.messages.at(-1)!.id + 1);
      expect(hist.messages.filter((m) => pubIds.includes(m.id)).map((m) => m.responseId)).toEqual([respId, respId]);

      await f.close();
      const re = await mkHub({ stateDir: f.dir, bindHost: "127.0.0.1", enableLocalEnv: true });
      const rv = await re.hub.getTopicView(topic.id);
      expect(parts(rv.messages).filter((p) => p.type === "device-invitation")).toEqual([invCard]);
      expect(parts(rv.messages).find((p) => p.type === "ui")).toMatchObject({ card: actR.data.card });
      expect((await re.api.post(actUrl, actIn)).data).toMatchObject({ ...actR.data, deduplicated: true });
      expect(rv.messages.filter((m) => pubIds.includes(m.id)).map((m) => m.responseId)).toEqual([respId, respId]);
      expect(rv.messages.find((m) => m.text === "sent-files")?.responseId).toBe(respId);
    },
  );

  it("enforces publication ordering, media cookies, cross-device sharing & private draft isolation", async () => {
    stubCleanEnv();
    const f = await mkHub({ bindHost: "127.0.0.1", enableLocalEnv: true, envTokens: { "rich-chat-node": NODE_TOK } });
    const wsDir = path.join(f.dir, "workspace");
    fs.writeFileSync(path.join(wsDir, "result.txt"), "ready artifact");
    fs.writeFileSync(path.join(f.dir, "private-state.txt"), "sibling");
    const origSave = f.hub.uploads.saveUploadStream.bind(f.hub.uploads);
    vi.spyOn(f.hub.uploads, "saveUploadStream").mockImplementationOnce(async (i) => {
      await new Promise((r) => setTimeout(r, 35));
      return origSave(i);
    });
    f.scripted.setHandlers({
      fallback: [
        () => toolTurn("tool_search", { query: "kulo_publish_asset", limit: 3 }),
        () => fauxAssistantMessage([
          fauxToolCall("kulo_publish_asset", { path: "result.txt" }),
          fauxToolCall("kulo_ui_show", uiForm() as unknown as Rec),
        ], { stopReason: "toolUse" }),
        () => textTurn("ready"),
      ],
    });
    await f.hub.sendUserMessage("pub");
    const v1 = await f.settled("root", (v) =>
      parts(v.messages).some((p) => p.type === "file") && parts(v.messages).some((p) => p.type === "ui"));
    expect(parts(v1.messages).filter((p) => p.type === "file" || p.type === "ui").map((p) => p.type))
      .toEqual(["file", "ui"]);
    const fPart = parts(v1.messages).find((p) => p.type === "file") as Extract<MessagePart, { assetId: string }>;
    expect((await f.api.get(fPart.asset!.url)).text).toBe("ready artifact");

    f.scripted.setHandlers({
      fallback: [
        () => fauxAssistantMessage([
          fauxToolCall("kulo_publish_asset", { path: path.join(f.dir, "private-state.txt") }),
          fauxToolCall("kulo_ui_show", uiForm("Next") as unknown as Rec),
        ], { stopReason: "toolUse" }),
        () => textTurn("blocked"),
      ],
    });
    await f.hub.sendUserMessage("protected");
    const v2 = await f.settled("root", (v) => v.messages.some((m) => m.text.includes("blocked")));
    expect([parts(v2.messages).filter((p) => p.type === "file").length, parts(v2.messages).filter((p) => p.type === "ui").length])
      .toEqual([1, 2]);
    const pubR = allToolResults(await f.hub.rootConversation.context(CTX), "kulo_publish_asset").at(-1)!;
    expect([pubR.isError, JSON.stringify(pubR.content).includes("资源必须位于当前工作区内")]).toEqual([true, true]);

    const att = await f.upload("s.txt", "abcdefghij");
    const ms = await f.api.post("/api/media/session");
    const cookie = ms.headers.get("set-cookie")!.split(";")[0]!;
    expect(ms.headers.get("set-cookie")).toContain("HttpOnly; SameSite=Strict");
    expect((await f.api.get(att.url, { token: null, headers: { cookie } })).text).toBe("abcdefghij");
    const hd = await f.api.request("HEAD", att.url, { token: null, headers: { cookie } });
    expect([hd.status, hd.headers.get("content-length"), hd.text]).toEqual([200, "10", ""]);
    const rg = await f.api.get(att.url, { token: null, headers: { cookie, range: "bytes=2-5" } });
    expect([rg.status, rg.headers.get("content-range"), rg.text]).toEqual([206, "bytes 2-5/10", "cdef"]);
    for (const [m, p] of [["POST", "/api/uploads"], ["GET", "/api/settings"], ["POST", "/api/media/session"]] as const) {
      expect(await f.st(m, p, undefined, { token: null, headers: { cookie } })).toBe(401);
    }
    expect(await wsUpgradeStatus(f.srv.clientWsUrl, { cookie })).toBe(401);
    for (const tok of [null, NODE_TOK]) {
      for (const [m, p] of [["GET", att.url], ["POST", "/api/media/session"], ["GET", `/api/uploads/${att.id}/meta`]] as const) {
        expect(await f.st(m, p, undefined, { token: tok })).toBe(401);
      }
    }
    expect(await f.st("POST", `/api/media/session?token=${ADMIN}`, undefined, NO_TOK)).toBe(401);
    expect(await f.st("POST", "/api/media/session", undefined, { headers: { origin: "https://invalid.example" } })).toBe(403);

    await f.enable();
    const [devA, devB] = [(await f.pair("A")).config, (await f.pair("B")).config];
    const upA = await f.upload("real.txt", "real data", { token: devA.clientToken });
    expect([await f.st("GET", upA.url, undefined, { token: devA.clientToken }), await f.st("GET", upA.url, undefined, { token: devB.clientToken })])
      .toEqual([200, 403]);
    const [wsA, wsB] = [await f.wsCli(f.srv.clientWsUrl, devA.clientToken), await f.wsCli(f.srv.clientWsUrl, devB.clientToken)];
    await Promise.all([wsA.waitType("hub.snapshot"), wsB.waitType("hub.snapshot")]);
    wsB.send({ type: "chat.send", content: "steal", attachments: [upA], requestId: "steal" });
    await wsB.waitType("hub.error", (m) => m.requestId === "steal");
    f.scripted.setHandlers({ fallback: () => textTurn("ack") });
    const fakeAtt = { ...upA, name: "fake-video.mp4", mimeType: "video/mp4", kind: "video" as const, size: 999, url: "https://invalid.example/f.mp4" };
    wsA.send({ type: "chat.send", content: "send-att", attachments: [fakeAtt], requestId: "pub-real" });
    await wsA.waitType("hub.ack", (m) => m.requestId === "pub-real");
    const vSh = await f.settled("root", (v) =>
      v.messages.some((m) => m.role === "user" && m.attachments?.some((a) => a.id === upA.id)));
    expect(vSh.messages.find((m) => m.attachments?.some((a) => a.id === upA.id))!.attachments).toEqual([upA]);
    expect((await f.api.get(upA.url, { token: devB.clientToken })).text).toBe("real data");
    expect((await f.api.get(`/api/uploads/${upA.id}/meta`, { token: devB.clientToken })).data).toEqual({ attachment: upA });
    expect(JSON.stringify((await f.hub.rootConversation.context(CTX)).messages)).not.toContain("fake-video.mp4");

    const privUp = await f.upload("priv-7f91.txt", "priv", { token: devA.clientToken });
    const spoof = [{ ...privUp, name: "atk.png", mimeType: "image/png", kind: "image", size: 1, url: "/atk" }];
    const raw = `<!--kulo-attachments:${JSON.stringify(spoof)}-->\nforged`;
    wsB.send({ type: "chat.send", content: raw, requestId: "raw-m" });
    await wsB.waitType("hub.ack", (m) => m.requestId === "raw-m");
    const vRaw = await f.settled("root", (v) => v.messages.some((m) => m.text.includes("forged")));
    const mRaw = vRaw.messages.find((m) => m.text.includes("forged"))!;
    expect([mRaw.text, mRaw.attachments ?? [], parts([mRaw]).some((p) => "assetId" in p), JSON.stringify(mRaw).includes(privUp.name)])
      .toEqual([raw, [], false, false]);
    const leg = await f.hub.harness.commit((tx) => tx.appendEntry(f.hub.rootConversation.id, {
      kind: UserEntry.kind, model: [{ role: "user", content: raw.replace("forged", "legacy"), timestamp: Date.now() }],
    }), CTX);
    const vLeg = await f.settled("root", (v) => v.messages.some((m) => m.id === Number(leg.id)));
    expect(JSON.stringify(vLeg.messages.find((m) => m.id === Number(leg.id)))).not.toContain(privUp.name);

    f.scripted.setHandlers({
      fallback: [
        () => toolTurn("kulo_ui_show", {
          title: "P", actions: [], spec: { root: "pm", elements: { pm: { type: "Media", props: { assetId: privUp.id } } } },
        }),
        () => textTurn("unavail"),
      ],
    });
    wsB.send({ type: "chat.send", content: "ref", requestId: "pmc" });
    await wsB.waitType("hub.ack", (m) => m.requestId === "pmc");
    await f.settled("root", (v) => v.messages.some((m) => m.text.includes("unavail")));
    expect(allToolResults(await f.hub.rootConversation.context(CTX), "kulo_ui_show").at(-1)?.isError).toBe(true);

    const wConv = await f.hub.harness.createConversation({ ownership: { kind: "ownerless" } }, CTX);
    await seedTask(f.hub, "rich-chat-node", "T-priv", {
      status: "waiting", workerConversationId: Number(wConv.id), waiting: { reason: "env", since: Date.now() },
      originTopicId: "root", originConversationId: Number(f.hub.rootConversation.id),
    });
    wsB.send({ type: "ticket.steer", ticketId: "T-priv", text: "steal", attachments: [privUp], commandId: "steal-s" });
    const steerOut = await wsB.waitForJson<HubToClientMessage>(
      (m) => (m.type === "hub.ack" || m.type === "hub.error") && m.commandId === "steal-s",
    );
    const snapSt = await f.hub.harness.snapshot(KuloStateDoc, CTX);
    expect([steerOut.type, snapSt!.tickets["T-priv"]!.resumeAttachmentIds, snapSt!.processedCommands?.["steal-s"]])
      .toEqual(["hub.error", undefined, undefined]);
    expect([await f.st("GET", privUp.url, undefined, { token: devB.clientToken }), f.hub.uploads.getUpload(privUp.id)!.record.referenceScopes])
      .toEqual([403, []]);
  });
});

describe("capability workflow & multi-device skill worker resolution", () => {
  it("onboards, configures, isolates secrets, recovers Worker media waits & confirms remove", async () => {
    const f1 = await mkHub({ bindHost: "127.0.0.1", enableLocalEnv: true, withTitleRouter: true });
    const tmpl = (await f1.hub.listProviders())[0]!;
    vi.spyOn(f1.hub, "listProviders").mockResolvedValue([
      { ...tmpl, id: "api-image-source", name: "img-src", builtin: false, authenticated: true, authType: "api_key", baseUrl: "https://images.example/v1" },
      { ...tmpl, id: "api-sub-source", builtin: false, authenticated: true, authType: "oauth", baseUrl: "https://sub.example/v1" },
    ]);
    const transcripts: string[] = [];
    let ph = 0;
    f1.scripted.setHandlers({
      respond: (ctx) => {
        transcripts.push(JSON.stringify(ctx));
        return ++ph === 1 ? toolTurn("kulo_capabilities_read") : textTurn("which-img");
      },
    });
    await f1.hub.settingsAssistant.send("添加图像模型", SET_CTX, "img-onboard");
    await waitFor(async () => ph >= 2 && !(await f1.hub.settingsAssistant.getSnapshot()).live.busy);
    const tr = transcripts.at(-1)!;
    for (const s of [
      "grounded in user-supplied docs", "The Image Settings form and right-hand chat share one server draft",
      "never guessed from model names", "credentialProviders", "api-image-source",
      "credentialProviderId", "adding a key never auto-enables paid generation",
    ]) expect(tr).toContain(s);
    expect(tr).not.toContain("GPT Image 2.6可用GIF");
    const ws1 = await f1.hub.getCapabilitiesSnapshot(SET_CTX.clientId);
    expect(ws1.imageSetup?.providers.find((p) => p.id === "api-sub-source"))
      .toMatchObject({ authType: "oauth", imageSupported: false });
    expect((await f1.hub.capabilities.snapshot()).capabilities).toEqual([]);

    let genCount = 0;
    let gate: Promise<void> | undefined;
    const imgSrv = await createMockHttpServer({
      "POST /v1/images/generations": async (req) => {
        genCount++;
        expect(req.headers.authorization).toBe(`Bearer ${IMG_KEY}`);
        await gate;
        return { data: [{ b64_json: PNG_B64 }] };
      },
      "*": () => ({ id: "gpt-image-2.6-flare", data: [{ id: "gpt-image-2.6-flare" }] }),
    });
    const baseUrl = `${imgSrv.url}/v1`;
    const cfgPayload = { name: "img", adapter: "openai-image", modelId: "gpt-image-2.6-flare", baseUrl, allowTaskGeneration: true };
    ph = 0;
    f1.scripted.setHandlers({
      respond: (ctx) => {
        transcripts.push(JSON.stringify(ctx));
        if (++ph === 1) return toolTurn("kulo_capabilities_read");
        if (ph === 2) return toolTurn("kulo_capability_configure", { config: JSON.stringify(cfgPayload) });
        return textTurn("need-key");
      },
    });
    await f1.hub.settingsAssistant.send("添加生图", SET_CTX, "setup-once");
    await waitFor(async () =>
      !(await f1.hub.settingsAssistant.getSnapshot()).live.busy
      && (await f1.hub.capabilities.snapshot()).capabilities.length === 1);
    const ws2 = await f1.hub.getCapabilitiesSnapshot(SET_CTX.clientId);
    expect(ws2.skills.map((s) => s.id)).toEqual(["genui-cards", "interactive-html"]);
    const imgCat = await f1.hub.skills.catalog("chat", { capabilities: [], mediaKinds: ["image"] });
    expect(imgCat.map((s) => s.id)).toContain("image-generation");
    const pendingIn = ws2.inputs.find((i) => i.status === "pending")!;
    expect(await f1.st("GET", "/api/capabilities", undefined, NO_TOK)).toBe(401);
    expect(await f1.st("POST", `/api/capabilities/inputs/${pendingIn.id}`, { clientId: "other", secret: IMG_KEY })).toBe(403);
    const saved = await f1.api.post(`/api/capabilities/inputs/${pendingIn.id}`, { clientId: SET_CTX.clientId, secret: IMG_KEY });
    expect([saved.status, saved.text.includes(IMG_KEY)]).toEqual([200, false]);
    expect((await f1.hub.getCapabilitiesSnapshot("other")).inputs).toEqual([]);
    const cap = ws2.capabilities[0]!;
    await f1.hub.capabilities.check(cap.id);
    expect(genCount).toBe(0);

    ph = 0;
    f1.scripted.setHandlers({
      respond: (ctx) => {
        transcripts.push(JSON.stringify(ctx));
        if (ph === 0 && !collectContextTools(ctx).has("kulo_media_capabilities")) {
          return toolTurn("tool_search", { query: "kulo_media_capabilities", limit: 3 });
        }
        if (++ph === 1) return toolTurn("kulo_media_capabilities");
        if (ph === 2) return toolTurn("kulo_generate_image", { operation_id: "hero-v1", capability_id: cap.id, prompt: "flower" });
        return textTurn(ph === 3 ? "submitted" : "[COORDINATOR_OK]");
      },
    });
    await f1.hub.sendUserMessage("draw", { requestId: "img-chat" });
    await waitFor(async () => (await f1.hub.mediaJobs.list()).some((j) => j.status === "completed" && Boolean(j.deliveredAt)));
    const j1 = (await f1.hub.mediaJobs.list())[0]!;
    const rep = await f1.hub.mediaJobs.create({
      operationId: "hero-v1", capabilityId: cap.id, kind: "image", prompt: "flower", source: j1.source,
    });
    expect([j1.assets[0]?.kind, rep.id, genCount]).toEqual(["image", j1.id, 1]);
    await f1.settled("root", (v) => ph >= 4 && parts(v.messages).some((p) => p.type === "image" && p.assetId === j1.assets[0]?.id));
    expect(JSON.stringify(await f1.hub.getCapabilitiesSnapshot(SET_CTX.clientId))).not.toContain(IMG_KEY);
    expect(transcripts.join("\n")).not.toContain(IMG_KEY);

    const g = Promise.withResolvers<void>();
    registerCleanup(() => g.resolve());
    gate = g.promise;
    const f2 = await mkHub({ bindHost: "127.0.0.1", enableLocalEnv: true, withTitleRouter: true });
    const c2 = await f2.hub.capabilities.configure({ commandId: "ic", ...cfgPayload });
    const ci = await f2.hub.capabilities.requestInput(c2.id, "secret", SET_CTX.clientId);
    await f2.hub.capabilities.submitInput(ci.id, SET_CTX.clientId, { secret: IMG_KEY });
    let wp = 0;
    const mainIn: TranscriptContext[] = [];
    f2.scripted.setHandlers({
      respond: async (ctx) => {
        if (collectContextTools(ctx).has("kulo_dispatch")) {
          mainIn.push(ctx);
          return textTurn("ack");
        }
        if (wp === 0 && !collectContextTools(ctx).has("kulo_generate_image")) {
          return toolTurn("tool_search", { query: "kulo_generate_image", limit: 3 });
        }
        if (++wp === 1) return toolTurn("kulo_generate_image", { operation_id: "w-ref-v1", capability_id: c2.id, prompt: "leaf" });
        if (wp === 2) return toolTurn("kulo_wait", { reason: "external", detail: "wait", job_id: (await f2.hub.mediaJobs.list())[0]!.id });
        if (wp === 3) {
          return toolTurn("kulo_media_export", { asset_id: (await f2.hub.mediaJobs.list())[0]!.assets[0]!.id, path: "reference.png" });
        }
        return reportTurn("done");
      },
    });
    const tk = await f2.hub.dispatchTicket({ commandId: "wm", title: "asset", goal: "gen", scope: "task", role: "developer" });
    await waitFor(async () => (await f2.hub.inspectTicketDetail(tk.id)).ticket.status === "waiting", 12_000);
    const wt = (await f2.hub.inspectTicketDetail(tk.id)).ticket;
    const wj = (await f2.hub.mediaJobs.list())[0]!;
    expect([wt.runEpoch > wj.source.runEpoch!, wt.waiting?.externalJobIds?.includes(wj.id)]).toEqual([true, true]);
    g.resolve();
    await waitFor(async () => (await f2.hub.inspectTicketDetail(tk.id)).ticket.status === "ready", 12_000);
    const comp = (await f2.hub.inspectTicketDetail(tk.id)).ticket;
    const asset = (await f2.hub.mediaJobs.get(wj.id)).assets[0]!;
    expect([fs.readFileSync(path.join(comp.workspaceDir, "reference.png")), genCount, wp]).toEqual([PNG, 2, 4]);
    await waitFor(async () =>
      Boolean((await f2.hub.mediaJobs.get(wj.id)).deliveredAt)
      && mainIn.some((c) => JSON.stringify(c).includes(asset.id))
      && !(await f2.hub.getTopicView("root")).live.busy, 12_000);
    const scopes = f2.hub.uploads.getUpload(asset.id)!.record.referenceScopes;
    const rootImgs = async () => parts((await f2.hub.getTopicView("root")).messages).filter((p) => p.type === "image").length;
    expect([scopes.includes(`ticket:${tk.id}`), scopes.includes(`conversation:${Number(f2.hub.rootConversation.id)}`), await rootImgs()])
      .toEqual([true, false, 0]);

    let rp = 0;
    let inspImg: unknown;
    let beforePub = -1;
    f2.scripted.setHandlers({
      respond: async (ctx) => {
        if (++rp === 1) return toolTurn("kulo_inspect_asset", { asset_id: asset.id });
        if (rp === 2) {
          inspImg = allToolResults(ctx, "kulo_inspect_asset").at(-1)?.content.find((p) => p.type === "image");
          beforePub = await rootImgs();
          return toolTurn("kulo_publish_asset", { asset_id: asset.id });
        }
        return textTurn("published");
      },
    });
    await f2.hub.sendUserMessage("inspect", { requestId: "rev-w" });
    await f2.settled("root", () => rp >= 3);
    expect([inspImg, beforePub, await rootImgs()]).toEqual([{ type: "image", data: PNG_B64, mimeType: "image/png" }, 0, 1]);
    expect((await f2.hub.harness.snapshot(KuloStateDoc, CTX))?.workerArtifacts?.[tk.id]).toEqual([]);

    let rmP = 0;
    f2.scripted.setHandlers({
      respond: (ctx) => {
        if (rmP === 1 && !collectContextTools(ctx).has("kulo_capability_manage")) {
          return toolTurn("tool_search", { query: "kulo_capability_manage", limit: 3 });
        }
        if (++rmP === 1) return toolTurn("kulo_capabilities_read");
        return rmP === 2 ? toolTurn("kulo_capability_manage", { action: "remove", id: c2.id }) : textTurn("confirm");
      },
    });
    f2.hub.settingsAssistant.updateContext(SET_CTX);
    await f2.hub.settingsAssistant.send("移除", SET_CTX, "rm-media");
    await waitFor(async () => {
      const s = await f2.hub.settingsAssistant.getSnapshot();
      return !s.live.busy && s.actions.some((a) => a.status === "pending");
    });
    const act = (await f2.hub.settingsAssistant.getSnapshot()).actions.find((a) => a.status === "pending")!;
    await expect(f2.hub.settingsAssistant.decide(act.id, "confirm", "foreign-client")).rejects.toThrow("另一台浏览器");
    await f2.hub.settingsAssistant.decide(act.id, "confirm", SET_CTX.clientId);
    await f2.hub.settingsAssistant.decide(act.id, "confirm", SET_CTX.clientId);
    expect((await f2.hub.capabilities.snapshot()).capabilities).toEqual([]);
  }, 30_000);

  it.skipIf(!NATIVE_WORKERS)("gates Skills by Computer Use toggles & memory knowledge guidance", async () => {
    stubCleanEnv();
    stubEnv({ KULO_COMPUTER_USE: "browser,desktop" });
    const runSkillHub = async (memory?: KuloHubConfigOverrides["memory"]) => {
      const reqs: TranscriptContext[] = [];
      let ops: Array<{ name: string; args: Rec }> = [];
      let st = 0;
      const f = await mkHub({
        bindHost: "127.0.0.1", enableLocalEnv: true, memory,
        respond: (ctx) => {
          if (!collectContextTools(ctx).has("kulo_report")) return textTurn("ack");
          reqs.push(ctx);
          const op = ops[st++];
          return op ? toolTurn(op.name, op.args) : reportTurn("done");
        },
      });
      f.hub.connectionManager.rememberSecrets(["false"]);
      const ws = path.join(f.dir, "project");
      fs.mkdirSync(ws, { recursive: true });
      fs.writeFileSync(path.join(ws, "package.json"), JSON.stringify({ name: "skill-flow", private: true }));
      const proj = await f.hub.projects.create({ commandId: "sp", name: "S", deviceId: "local", workspaceDir: ws });
      const disp = async (cmdId: string, nextOps: typeof ops) => {
        ops = nextOps;
        st = 0;
        const tk = await f.hub.dispatchTicket({ commandId: cmdId, title: "S", goal: "G", scope: "P", role: "coder", projectId: proj.id });
        await waitFor(async () => {
          const cur = (await f.hub.inspectTicketDetail(tk.id)).ticket;
          return cur.status === "ready" && !cur.cleanupPending;
        }, 15_000);
        const done = (await f.hub.inspectTicketDetail(tk.id)).ticket;
        const c = await f.hub.harness.conversation(done.workerConversationId as ConversationId, CTX);
        return { ticket: done, results: allToolResults(await c!.context(CTX)).filter((m) => m.toolName.startsWith("kulo_skill_")) };
      };
      return { ...f, reqs, disp };
    };

    const h1 = await runSkillHub();
    const r1 = await h1.disp("sk-on", [
      { name: "kulo_skill_read", args: { id: "browser-automation" } },
      { name: "kulo_skill_read", args: { id: "desktop-automation", resource: "references/macos.md" } },
      { name: "kulo_skill_read", args: { id: "interactive-html" } },
      { name: "kulo_skill_materialize", args: { id: "browser-automation" } },
    ]);
    const c1 = catalog(h1.reqs[0]!);
    for (const id of ["browser-automation", "desktop-automation", "interactive-html"]) expect(c1).toContain(`"id":"${id}"`);
    for (const id of ["image-generation", "video-generation", "hindsight-knowledge"]) expect(c1).not.toContain(`"id":"${id}"`);
    expect([r1.results.length, r1.results.every((r) => !r.isError)]).toEqual([4, true]);
    const matRaw = r1.results.find((r) => r.toolName === "kulo_skill_materialize")!.content
      .filter((p) => p.type === "text").map((p) => p.text).join("\n");
    const mat = JSON.parse(matRaw);
    expect([
      mat.id, mat.directory.startsWith(`${r1.ticket.scratchDir}${path.sep}`),
      fs.readFileSync(path.join(mat.directory, "SKILL.md"), "utf8").includes("kulo_browser"),
    ]).toEqual(["browser-automation", true, true]);

    const bef = await h1.hub.getCapabilitiesSnapshot();
    expect(bef.computerUse).toEqual({ browserEnabled: true, desktopEnabled: true });
    const putR = await h1.api.put("/api/capabilities/computer-use", {
      browserEnabled: false, desktopEnabled: false, expectedRevision: bef.revision, commandId: "cu-off",
    });
    expect([putR.status, (putR.data as { computerUse: unknown }).computerUse])
      .toEqual([200, { browserEnabled: false, desktopEnabled: false }]);
    expect((await h1.hub.rootConversation.agent(CTX)).callable.map((t) => t.name)).not.toContain("kulo_browser");
    const rOff = await h1.disp("sk-off", [
      { name: "kulo_skill_read", args: { id: "browser-automation" } },
      { name: "kulo_skill_read", args: { id: "desktop-automation" } },
    ]);
    const cOff = catalog(h1.reqs.at(-1)!);
    expect([
      cOff.includes('"id":"interactive-html"'), cOff.includes('"id":"browser-automation"'),
      cOff.includes('"id":"desktop-automation"'), rOff.results.every((r) => r.isError),
    ]).toEqual([true, false, false, true]);
    const wConvOff = await h1.hub.harness.conversation(rOff.ticket.workerConversationId as ConversationId, CTX);
    const wCallable = (await wConvOff!.agent(CTX)).callable.map((t) => t.name);
    expect([wCallable.includes("kulo_browser"), wCallable.includes("kulo_desktop")]).toEqual([false, false]);

    stubEnv({ KULO_COMPUTER_USE: "" });
    const h2 = await runSkillHub({
      enabled: true, knowledgeGuidanceEnabled: false, endpoint: "http://127.0.0.1:19999",
      accessMode: "kulo", routerApiKey: "r".repeat(36), workerApiKey: "w".repeat(36),
    });
    const mOff = await h2.disp("mem-off", [{ name: "kulo_skill_read", args: { id: "hindsight-knowledge" } }]);
    expect([catalog(h2.reqs[0]!).includes('"id":"hindsight-knowledge"'), mOff.results[0]?.isError]).toEqual([false, true]);
    const postM = await h2.api.post<{ connection: { knowledgeGuidanceEnabled?: boolean } }>(
      "/api/memory/service/knowledge-guidance",
      { enabled: true, expectedRevision: h2.hub.getSettingsView().blocks.memory.revision },
    );
    expect([postM.status, postM.data.connection.knowledgeGuidanceEnabled]).toEqual([200, true]);
    const mOn = await h2.disp("mem-on", [{ name: "kulo_skill_read", args: { id: "hindsight-knowledge" } }]);
    expect([catalog(h2.reqs.at(-1)!).includes('"id":"hindsight-knowledge"'), mOn.results[0]?.isError]).toEqual([true, false]);
  }, 30_000);

  it("resolves orchestrator multi-device Skills when online & denies on disconnect", async () => {
    stubCleanEnv();
    stubEnv({ KULO_COMPUTER_USE: "browser,desktop" });
    const reqs: TranscriptContext[] = [];
    const f = await mkHub({
      bindHost: "127.0.0.1", enableLocalEnv: true,
      envTokens: { "device-macbook": "mb-tok", "device-macmini": "mm-tok" },
      respond: (ctx, c) => {
        reqs.push(ctx);
        if (c.index === 0) return toolTurn("kulo_skill_read", { id: "desktop-automation" });
        if (c.index === 1) return toolTurn("kulo_skill_read", { id: "desktop-automation", resource: "references/macos.md" });
        if (c.index === 2) return textTurn("multi-ok");
        if (c.index === 3) return toolTurn("kulo_skill_read", { id: "desktop-automation" });
        return textTurn("off-err");
      },
    });
    const mkAgent = async (envId: string, name: string, authToken: string) => {
      const rootDir = path.join(f.dir, envId);
      fs.mkdirSync(rootDir, { recursive: true });
      const a = new KuloEnvAgent({
        hubUrl: f.srv.envWsUrl, envId, name, rootDir, authToken,
        capabilities: ["agent-browser", "agent-desktop"], reconnect: false,
      });
      await a.start();
      registerCleanup(() => a.stop());
      return a;
    };
    const [mb, mm] = [await mkAgent("device-macbook", "Macbook", "mb-tok"), await mkAgent("device-macmini", "MacMini", "mm-tok")];
    const online = (id: string) => Boolean(f.hub.envManager.getEnvDescriptor(id)?.online);
    await waitFor(() => online("device-macbook") && online("device-macmini"));

    await f.hub.sendUserMessage("看看 computer use 在 Macbook 和 MacMini 上是否有效", {
      source: { deviceId: "device-macbook", name: "Macbook", kind: "computer" }, requestId: "m1",
    });
    await f.hub.rootConversation.waitForIdle(CTX);
    expect([catalog(reqs[0]!).includes('"id":"desktop-automation"'), catalog(reqs[0]!).includes('"id":"browser-automation"')])
      .toEqual([true, true]);
    const sr1 = allToolResults(await f.hub.rootConversation.context(CTX), "kulo_skill_read");
    const txt = sr1.map((r) => r.content.filter((p) => p.type === "text").map((p) => p.text).join("\n")).join("\n");
    expect([sr1.length, sr1[0]?.isError, sr1[1]?.isError, txt.includes("设置 → 系统权限"), txt.includes('state: "blocked"')])
      .toEqual([2, false, false, true, true]);

    await mb.stop();
    await mm.stop();
    await waitFor(() => !online("device-macbook") && !online("device-macmini"));
    await f.hub.sendUserMessage("在 Macbook 和 MacMini 上检查桌面自动化", { requestId: "m2" });
    await f.hub.rootConversation.waitForIdle(CTX);
    expect(catalog(reqs[3]!)).not.toContain('"id":"desktop-automation"');
    expect(allToolResults(await f.hub.rootConversation.context(CTX), "kulo_skill_read").at(-1)?.isError).toBe(true);
  });
});
