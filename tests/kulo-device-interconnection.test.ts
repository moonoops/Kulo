import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { BACKGROUND_CONTEXT as CTX } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { UserEntry, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import { collectDeviceSystemInfo, DeviceRoleTransitions, readPeerConfig, savePeerConfig,
  startDevicePeer } from "@kulo/env";
import { startKuloHubServer, type KuloHub } from "@kulo/hub";
import type { KuloHubConfigOverrides } from "../packages/hub/src/config.js";
import type { KuloHubServerOptions } from "../packages/hub/src/server.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import {
  parseDeviceJoinInput, parseStandaloneDeviceInvitation,
  type ChatAttachment, type ChatDisplayItem, type DeviceInterconnectionView, type DeviceInvitation,
  type DevicePeerConfig, type HubToClientMessage, type MessagePart,
  type RolePreset, type SettingsAssistantContext, type UiActionInput, type UiActionReceipt, type UiCardSnapshot,
} from "@kulo/protocol";
import { ContentPublicationEntry, type ContentPublicationData } from "../packages/hub/src/ui-cards.js";
import { makePeerConfig, makeUiFormCard } from "./helpers/domain-fixtures.js";
import { HUB_TEST_ADMIN_TOKEN as ADMIN } from "./helpers/hub-auth.js";
import {
  allToolResults, collectContextTools, createHubApiClient, createHubFixture, disableQuietHours,
    createProjectAndDispatch,
  createScriptedModels, extractSkillCatalog, seedKuloTicket, textTurn, toolResultText,
  toolTurn, waitForTicketStatus, waitForTopicSettled, type ScriptedFn, type ScriptedHandler,
} from "./helpers/hub-harness.js";
import { saveFixtureMember } from "./helpers/fixture-member.js";
import { installMockExternalWorker } from "./helpers/mock-external-worker.js";
import { connectHubWs, connectWsClient, createMockHttpServer, startEnvAgent,
  waitWsClosed, wsUpgradeStatus } from "./helpers/net-ws-harness.js";
import { resolveMobileConnectorBinary, stubCleanHubEnv as stubCleanEnv, stubMockMobileConnector } from "./helpers/push-harness.js";
import { createDeferred, createGate, readJson, registerCleanup, stubEnv, TINY_PNG,
  TINY_PNG_B64, useTempDir, waitFor, writeFile, writeJson } from "./helpers/temp-env.js";

type Rec = Record<string, unknown>;
type ApiOpts = { token?: string | null; headers?: Record<string, string> };
type Method = "GET" | "POST" | "PATCH" | "DELETE";
const NO_TOK: ApiOpts = { token: null };
const [NODE_TOK, IMG_KEY, DEV, MSG, MS] = ["kulo-rich-chat-node-tok", "kulo-wf-fixture-key",
  "/api/devices", "/api/topics/root/messages", "/api/media/session"];
const SET_CTX: SettingsAssistantContext = { module: "capabilities", appearance: "light",
  hasUnsavedChanges: false, clientId: "capability-client" };
const NATIVE_WORKERS = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec");
const j = path.join;
const sysInfo = () => collectDeviceSystemInfo();
const parts = (msgs: Array<{ parts?: MessagePart[] }>): MessagePart[] => msgs.flatMap((m) => m.parts ?? []);
const byType = <T extends MessagePart["type"]>(msgs: Array<{ parts?: MessagePart[] }>, type: T) =>
  parts(msgs).filter((p): p is Extract<MessagePart, { type: T }> => p.type === type);
const wsUrl = (origin: string) => `${origin.replace(/^http/, "ws")}/ws/client`;
const hasSkill = (ctx: TranscriptContext, id: string) => extractSkillCatalog(ctx).includes(`"id":"${id}"`);
const eq = (a: unknown, b: unknown) => expect(a).toEqual(b);
const is = (a: unknown, b: unknown) => expect(a).toBe(b);
const mo = (a: unknown, b: unknown) => expect(a).toMatchObject(b as Rec);
const has = (v: unknown, s: string) => expect(typeof v === "string" ? v : JSON.stringify(v)).toContain(s);
const no = (v: unknown, s: string) => expect(typeof v === "string" ? v : JSON.stringify(v)).not.toContain(s);
const each = async <T>(xs: readonly T[], fn: (x: T, i: number) => unknown) => {
  for (let i = 0; i < xs.length; i++) {
    await fn(xs[i]!, i);
  }
};
function lanOrigin(port: number): string {
  const ip = Object.values(os.networkInterfaces()).flat().find((e) => e && !e.internal && e.family === "IPv4")?.address;
  if (!ip) throw new Error("Requires non-loopback IPv4 interface");
  return `http://${ip}:${port}`;
}
afterEach(() => vi.restoreAllMocks());

async function mkHub(opts: {
  stateDir?: string; port?: number; bindHost?: string | false; enableLocalEnv?: boolean;
  envTokens?: Record<string, string>;
  respond?: ScriptedFn; serverOpts?: KuloHubServerOptions; withTitleRouter?: boolean;
  roles?: Record<string, RolePreset>;
} = {}) {
  const dir = opts.stateDir ?? useTempDir("kulo-dev-");
  const scripted = createScriptedModels({
    modelId: "device-test-model", models: [{ id: "device-test-model", input: ["text", "image"] }],
    withTitleRouter: opts.withTitleRouter, respond: opts.respond ?? (() => textTurn("hub-ack")),
  });
  const fx = await createHubFixture({
    prefix: "kulo-dev-", models: scripted.models, modelId: "device-test-model",
      enableLocalEnv: opts.enableLocalEnv ?? false,
    http: { host: opts.bindHost === false ? undefined : (opts.bindHost ?? "0.0.0.0"),
      port: opts.port ?? 0, ...opts.serverOpts },
    config: { stateDir: dir, identityDir: j(dir, "identity"), localEnvRoot: j(dir,
      "workspace"), envTokens: opts.envTokens ?? {}, workerEnvIds: [],
      ...(opts.roles ? { roles: opts.roles } : {}) },
  });
  const [hub, srv, api] = [fx.hub, fx.server!, fx.api!];
  const origin = lanOrigin(srv.port);
  const devView = async (o?: ApiOpts) => (await api.get<DeviceInterconnectionView>(DEV, o)).data;
  const st = async (m: Method, p: string, body?: unknown, o?: ApiOpts) => (await api.request(m,
    p, { ...o, body })).status;
  const check = (rows: ReadonlyArray<readonly [Method, string, number, unknown?, ApiOpts?]>) =>
    each(rows, async ([m, p, want, b, o]) => is(await st(m, p, b, o), want));
  const enable = async (enabled = true, force = false) => {
    const r = await api.patch<DeviceInterconnectionView>(DEV, { enabled, force });
    is(r.status, 200);
    return r.data;
  };
  const invite = async (name = "laptop") => {
    const r = await api.post<DeviceInvitation>(`${DEV}/invitations`, { name, hubUrl: origin });
    is(r.status, 201);
    return { invitation: r.data, token: /'([A-Za-z0-9_-]+)'$/.exec(r.data.command)![1]! };
  };
  const pair = async (name = "laptop") => {
    const inv = await invite(name);
    const info = { ...sysInfo(), hostname: "test-laptop", ips: ["10.23.0.8", "fd00::8"] };
    const rootDir = j(dir, `workspace-${inv.invitation.deviceId}`);
    const r = await api.post<DevicePeerConfig>(`${DEV}/pair`, { inviteToken: inv.token,
      info, rootDir }, NO_TOK);
    eq([r.status, r.data.rootDir], [200, rootDir]);
    r.data.localPort = 0;
    return { ...inv, config: r.data, info };
  };
  const upload = async (name: string, text: string, o?: ApiOpts) =>
    (await api.post<{ attachment: ChatAttachment }>("/api/uploads", { name,
      mimeType: "text/plain", dataBase64: Buffer.from(text).toString("base64") },
      o)).data.attachment;
  const wsCli = (url = srv.clientWsUrl, token: string | undefined = ADMIN) => connectHubWs(url, token);
  const settled = (topicId: string, pred: (v: Awaited<ReturnType<KuloHub["getTopicView"]>>) => boolean) => waitForTopicSettled(hub,
    topicId, pred);
  const hasEnv = (id: string, online = false) => hub.envManager.listEnvs().some((e) => e.id === id && (!online || e.online));
  const on = (h: ScriptedHandler | ScriptedFn, asRespond = false) => scripted.setHandlers(asRespond ? { respond: h as ScriptedFn } : { fallback: h });
  return { dir, hub, srv, api, origin, devView, st, check, enable, invite, pair,
    upload, wsCli, settled, hasEnv, on, close: fx.close };
}

function rejectedEnvReg(url: string, envId: string, token: string, rootDir: string) {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => (ws.terminate(), reject(new Error("Revoked identity not rejected"))), 15_000);
    const done = (cb: () => void) => (clearTimeout(timer), cb());
    ws.once("error", (e) => done(() => reject(e)));
    ws.once("open", () => ws.send(JSON.stringify({ type: "env.register", envId,
      name: "old-env", platform: process.platform, arch: process.arch, rootDir, capabilities: ["fs",
      "bash"], token, info: sysInfo() })));
    ws.once("close", (code) => done(() => resolve(code)));
  });
}
async function sendAck(ws: Awaited<ReturnType<typeof connectHubWs>>, msg: { content: string; requestId: string; topicId?: string; attachments?: ChatAttachment[] }) {
  ws.send({ type: "chat.send", ...msg });
  await ws.waitType("hub.ack", (m) => m.requestId === msg.requestId);
}

describe("device interconnection onboarding, runtime & lifecycle", () => {
  it("handles chat invitations, owner/SSH authority, renaming, setup & pairing validation", async () => {
    const f = await mkHub({ bindHost: false });
    const route = `${DEV}/chat-invitations`;
    const view = await f.devView();
    const lan = `https://${new URL(view.hubUrls[0]!).hostname}:44321`;
    stubMockMobileConnector({
      hubId: view.hubId, spkiSHA256: "a".repeat(64), candidates: [{ route: "lan", origin: lan }],
      tailscale: { mode: "unavailable", state: "unavailable", loginAvailable: false },
    });
    const copy = { hubId: view.hubId, enable: true };
    await f.check([
      ["POST", route, 401, copy, NO_TOK], ["POST", route, 409, { ...copy, hubId: "other" }],
        ["POST", route, 409, { ...copy, enable: false }],
      ["POST", route, 403, copy, { headers: { "x-forwarded-for": "192.0.2.1" } }],
        ["POST", `${route}?token=${encodeURIComponent(ADMIN)}`, 403, copy, NO_TOK],
      ["GET", DEV, 401, undefined, NO_TOK], ["POST", `${DEV}/invitations`,
        409, { hubUrl: f.origin }],
      ["GET", "/connect/install.sh", 403, undefined, NO_TOK], ["POST", `${DEV}/pair`,
        403, { inviteToken: "bad" }, NO_TOK],
    ]);

    const bef = await f.devView();
    eq([bef.enabled, bef.devices.length, bef.role, bef.hubName], [false, 1,
      "hub", bef.devices[0]?.info?.hostname]);
    const ren = await f.api.patch<DeviceInterconnectionView>(`${DEV}/local`, { name: "  工作主脑  " });
    eq([ren.status, ren.data.hubName, await f.st("PATCH", `${DEV}/local`, { name: "" })],
      [200, "工作主脑", 400]);

    const inv1 = await f.api.post<{ instruction: string; expiresAt: number }>(route, copy);
    const p1 = parseStandaloneDeviceInvitation(inv1.data.instruction)!;
    eq([inv1.status, inv1.headers.get("cache-control"), p1.hubId, p1.hubName,
      p1.hubUrl, p1.spkiSHA256, inv1.data.expiresAt > Date.now() + 9 * 60_000],
      [201, "no-store", view.hubId, "工作主脑", lan, "a".repeat(64), true]);
    await waitFor(() => f.srv.host === "0.0.0.0");
    is((await f.devView()).hubUrls.includes(p1.hubUrl), true);
    await each(["install.sh", "install.ps1", "peer.mjs"], async (sc) => {
      const r = await f.api.get<string>(`/connect/${sc}`, NO_TOK);
      eq([r.status, r.headers.get("cache-control"), r.text.length > 100], [200, "no-store", true]);
    });
    const inv2 = await f.api.post<{ instruction: string }>(route, { ...copy, enable: false });
    eq([inv2.status, parseStandaloneDeviceInvitation(inv2.data.instruction)?.inviteToken !== p1.inviteToken], [201, true]);

    const pairBody = { inviteToken: p1.inviteToken, expectedHubId: p1.hubId, info: sysInfo() };
    const badHost = await f.api.post<{ code: string }>(`${DEV}/pair`, { ...pairBody,
      expectedHubId: "other" }, NO_TOK);
    eq([badHost.status, badHost.data.code], [401, "device_invitation_invalid"]);
    const paired = await f.api.post<DevicePeerConfig>(`${DEV}/pair`, pairBody, NO_TOK);
    is(paired.status, 200);
    const [pTok, pOpt] = [paired.data.clientToken, { token: paired.data.clientToken }];
    const [pView, prx] = [await f.devView(pOpt), await f.devView({ token: pTok,
      headers: { "x-forwarded-for": "203.0.113.9" } })];
    eq([pView.role, pView.hubName, pView.canManageHub, pView.canManageStandby,
      prx.canManageHub, prx.canManageStandby], ["joined", "工作主脑", true, true, false, false]);

    const pi = await f.api.post<DeviceInvitation>(`${DEV}/invitations`, { name: "p",
      hubUrl: f.origin }, pOpt);
    is(pi.status, 201);
    const ccn = `${DEV}/cluster-conflict-notice`;
    await f.check([
      ["POST", route, 201, copy, pOpt], ["POST", route, 403, copy, { token: pTok,
        headers: { "x-forwarded-for": "192.0.2.2" } }],
      ["POST", `${route}?token=${encodeURIComponent(pTok)}`, 403, copy, NO_TOK],
        ["POST", `${DEV}/pair`, 401, pairBody, NO_TOK],
      ["DELETE", `${DEV}/invitations/${pi.data.id}`, 200, undefined, pOpt],
        ["DELETE", ccn, 200, undefined, pOpt],
      ["DELETE", ccn, 403, undefined, { token: pTok, headers: { forwarded: "for=192.0.2.10" } }],
      ["DELETE", `${ccn}?token=${encodeURIComponent(pTok)}`, 403, undefined, NO_TOK],
      ["PATCH", DEV, 403, { enabled: false }, pOpt], ["PATCH", `${DEV}/local`,
        200, { name: "共享主脑" }, pOpt],
    ]);

    const { config: c2, token: t2, info: i2 } = await f.pair("headless");
    eq([c2.clientToken === c2.envToken, c2.clientToken === ADMIN], [false, false]);
    const rawList = (await f.api.get(DEV)).text;
    [c2.clientToken, c2.envToken, ADMIN, t2].forEach((cred) => no(rawList, cred));
    eq((JSON.parse(rawList) as DeviceInterconnectionView).devices.find((d) => d.id === c2.deviceId)?.info?.ips, i2.ips);
    const qPath = `${DEV}?token=${encodeURIComponent(c2.clientToken)}`;
    const qView = (await f.api.get<DeviceInterconnectionView>(qPath,
      { token: "invalid-hdr" })).data;
    eq([qView.role, qView.currentDeviceId], ["joined", c2.deviceId]);
    await f.check([
      ["POST", `${DEV}/pair`, 401, { inviteToken: t2, info: i2 }, NO_TOK], ["GET",
        "/api/topics", 401, undefined, { token: c2.envToken }],
      ["GET", "/api/topics", 200, undefined, { token: c2.clientToken }], ["PATCH",
        qPath, 403, { enabled: false }, { token: "invalid-hdr" }],
      ["PATCH", DEV, 400, { enabled: "yes" }], ["POST", `${DEV}/pair`, 400, [], NO_TOK],
    ]);
    if (process.platform !== "win32") is(fs.statSync(j(f.dir, "devices.json")).mode & 0o777, 0o600);
    await each(["http://127.0.0.1:7788", "http://localhost:7788", "ftp://example.com",
      "https://u:p@example.com", `${f.origin}/other`],
      async (hubUrl) => is(await f.st("POST", `${DEV}/invitations`, { hubUrl }), 400));

    const [vInv, can, exp] = [await f.invite(), await f.invite(), await f.invite()];
    await f.check([
      ["POST", `${DEV}/pair`, 400, { inviteToken: vInv.token, info: { ips: "bad" } }, NO_TOK],
      ["POST", `${DEV}/pair`, 200, { inviteToken: vInv.token, info: sysInfo() }, NO_TOK],
      ["DELETE", `${DEV}/invitations/${can.invitation.id}`, 200],
      ["POST", `${DEV}/pair`, 401, { inviteToken: can.token, info: sysInfo() }, NO_TOK],
    ]);
    const clk = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    try {
      is(await f.st("POST", `${DEV}/pair`, { inviteToken: exp.token,
        info: sysInfo() }, NO_TOK), 401);
    } finally {
      clk.mockRestore();
    }
    is((await f.devView()).devices.some((d) => d.id === can.invitation.deviceId || d.id === exp.invitation.deviceId), false);

    await f.close();
    const devPath = j(f.dir, "devices.json");
    const stored = readJson<{ devices: Array<{ id: string; kind: string }> }>(devPath);
    stored.devices.find((d) => d.id === c2.deviceId)!.kind = "ssh";
    writeJson(devPath, stored);
    const re = await mkHub({ stateDir: f.dir });
    const [rView, sshV] = [await re.devView(), await re.devView({ token: c2.clientToken })];
    eq([rView.hubName, rView.hubId, sshV.canManageHub, sshV.canManageStandby],
      ["共享主脑", view.hubId, false, false]);
    const c2Opt = { token: c2.clientToken };
    await re.check([
      ["POST", `${DEV}/${paired.data.deviceId}/standby`, 403, { enabled: true }, c2Opt],
      ["POST", "/api/cluster/handover", 403, { targetNodeId: paired.data.deviceId }, c2Opt],
      ["POST", "/api/mobile/invitations", 403, { name: "Blocked" }, c2Opt],
      ["POST", "/api/external-clients/connect", 403, { kind: "codex", envId: "local" }, c2Opt],
      ["POST", "/api/skills/import", 403, { source: "example/demo" }, c2Opt],
    ]);
  });

  it.skipIf(!fs.existsSync(resolveMobileConnectorBinary()))("pairs a desktop through the real LAN TLS connector and issues another invitation from that peer", async () => {
    const host = await mkHub({ bindHost: "127.0.0.1", serverOpts: {
      mobileConnector: { binaryPath: resolveMobileConnectorBinary(), systemTailscaleOrigins: [], enableTailscale: false },
      onJoinPeer: () => { throw new Error("self join"); },
    } });
    const view = await host.enable();
    const invite = await host.api.post<DeviceInvitation>(`${DEV}/invitations`, { hubUrl: view.hubUrls[0], requirePinned: true });
    is(invite.status, 201);
    const first = parseDeviceJoinInput(invite.data.joinInstruction!);
    is(first.hubUrl.startsWith("https://"), true);
    is(first.spkiSHA256?.length, 64);
    is(await host.st("POST", `${DEV}/join`, { input: invite.data.joinInstruction }), 400);

    const dir = useTempDir("kulo-lan-join-"), configPath = j(dir, "peer", "connection.json");
    let peer!: Awaited<ReturnType<typeof startDevicePeer>>;
    const roles = new DeviceRoleTransitions({ configPath, rootDir: j(dir, "workspace"), startPeer: async (config) => {
      peer = await startDevicePeer(config, { port: 0, configPath });
      registerCleanup(() => peer.close());
      return peer;
    } });
    const client = await mkHub({ bindHost: "127.0.0.1", serverOpts: { roleTransitions: roles } });
    const join = async (input: string) => {
      const r = await client.api.post<{ id: string }>(`${DEV}/join`, { input });
      is(r.status, 202);
      await waitFor(() => roles.lookup(r.data.id)?.status !== "switching", 15_000);
      return (await client.api.get(`${DEV}/role-transition?id=${r.data.id}`)).data;
    };
    mo(await join(`${first.hubUrl} ${first.inviteToken}`), { status: "failed", code: "device_tls_error", error: expect.stringContaining("自签名") });
    mo(await join(`${first.hubUrl} ${first.inviteToken} ${"0".repeat(64)}`), { status: "failed", code: "device_tls_error", error: expect.stringContaining("指纹") });
    is(readPeerConfig(configPath), null);
    mo(await join(invite.data.windowsCommand), { status: "ready" });
    const saved = readPeerConfig(configPath)!;
    eq([saved.hubUrl, saved.hubSpkiSHA256, peer.getActiveHubUrl(), host.hasEnv(saved.deviceId, true)],
      [first.hubUrl, first.spkiSHA256, first.hubUrl, true]);
    const api = createHubApiClient(peer.url, peer.authToken);
    const joined = (await api.get<DeviceInterconnectionView>(DEV)).data;
    eq([joined.role, joined.hubId, joined.hubUrls[0]], ["joined", view.hubId, first.hubUrl]);
    const next = await api.post<DeviceInvitation>(`${DEV}/invitations`, { hubUrl: joined.hubUrls[0] });
    is(next.status, 201);
    for (const value of [next.data.command, next.data.windowsCommand, next.data.joinInstruction!]) {
      const p = parseDeviceJoinInput(value);
      eq([p.hubUrl, p.spkiSHA256, p.inviteToken !== first.inviteToken], [first.hubUrl, first.spkiSHA256, true]);
    }
  });

  it("syncs shared Hub chat/tasks over real peer runtime, revokes on delete & survives restart", async () => {
    const f = await mkHub();
    await disableQuietHours(f.hub);
    await f.enable();
    const { config } = await f.pair();
    const cfgFile = j(f.dir, "peer-config/connection.json");
    stubEnv({ KULO_PEER_CONFIG: cfgFile });
    const peer = await startDevicePeer(config, { port: 0 });
    registerCleanup(() => peer.close());
    await peer.ready;
    await waitFor(() => f.hasEnv(config.deviceId, true), 15_000);
    const pApi = createHubApiClient(peer.url, peer.authToken);

    const exec = f.hub.envManager.createExecutionEnv(config.deviceId, config.rootDir);
    const fn = j(config.rootDir, "through-pi-env.txt");
    await waitFor(async () => (await exec.writeFile(fn, "written via Pi Env", CTX)).ok, 15_000);
    const rd = await exec.readTextFile(fn, CTX);
    eq([rd.ok && rd.value, fs.readFileSync(fn, "utf8")], ["written via Pi Env",
      "written via Pi Env"]);
    await seedKuloTicket(f.hub, config.deviceId);

    const [main, joined] = [await f.wsCli(), await f.wsCli(wsUrl(peer.url), peer.authToken)];
    const both = <T>(fn2: (c: typeof main) => Promise<T>) => Promise.all([fn2(main), fn2(joined)]);
    const [mSnap, jSnap] = await both((c) => c.waitType("hub.snapshot"));
    eq([jSnap.topics, jSnap.tickets, jSnap.envs.some((e) => e.id === config.deviceId && e.online)],
      [mSnap.topics, mSnap.tickets, true]);

    const cr = await pApi.post<{ id: string }>("/api/topics", { title: "peer-topic" });
    is(cr.status, 200);
    const tid = cr.data.id;
    await both((c) => c.waitType("hub.topics", (m) => m.topics.some((t) => t.id === tid)));
    main.send({ type: "topic.select", topicId: tid, requestId: "s-m" });
    joined.send({ type: "topic.select", topicId: tid, requestId: "s-j" });
    await both((c) => c.waitType("hub.messages", (m) => m.topicId === tid));
    joined.send({ type: "chat.send", topicId: tid, content: "from-peer", requestId: "p-in" });
    const [mA, pA] = await both((c) => c.waitType("hub.messages", (m) => m.topicId === tid && m.messages.some((x) => x.role === "assistant" && x.text === "hub-ack")));
    eq([pA.messages, pA.messages.some((x) => x.role === "user" && x.text === "from-peer")],
      [mA.messages, true]);
    const readAt = pA.messages.find(x => x.role === "assistant" && x.text === "hub-ack")!.createdAt!;
    const notice = await main.waitType("hub.notification", m => m.event.topicId === tid && m.event.kind === "reply_completed");
    is(notice.event.messageAt, readAt);
    joined.send({ type: "topic.read", topicId: tid, readAt });
    await both(c => c.waitType("hub.read_cursors", m => m.topicReadAt[tid] === readAt));
    joined.send({ type: "ticket.stop", ticketId: "T-SHARED", reason: "stop",
      commandId: "stop-peer" });
    const [mT, pT] = await both((c) => c.waitType("hub.tickets", (m) => m.tickets.some((t) => t.id === "T-SHARED" && t.status === "stopped")));
    eq([pT.tickets, (await pApi.get<{ items: Array<{ id: string }> }>("/api/topics")).data.items.some((t) => t.id === tid)],
      [mT.tickets, true]);

    const closed = waitWsClosed(joined.ws);
    is(await f.st("DELETE", `${DEV}/${config.deviceId}`), 200);
    await closed;
    await waitFor(() => !f.hasEnv(config.deviceId));
    eq([
      await f.st("GET", "/api/topics", undefined, { token: config.clientToken }),
      (await pApi.get("/api/topics")).status,
      await rejectedEnvReg(f.srv.envWsUrl, config.deviceId, config.envToken, config.rootDir),
      await f.st("DELETE", `${DEV}/local`),
    ], [401, 401, 4001, 400]);
    await peer.close();

    const { config: c2 } = await f.pair("pers");
    savePeerConfig(c2);
    if (process.platform !== "win32") is(fs.statSync(cfgFile).mode & 0o777, 0o600);
    const [origId, savedTopic, port] = [(await f.devView()).hubId, await f.hub.createTopic("kept-topic"), f.srv.port];
    await f.close();
    const re = await mkHub({ stateDir: f.dir, port });
    const p2 = await startDevicePeer(readPeerConfig()!, { port: 0 });
    registerCleanup(() => p2.close());
    await p2.ready;
    const j2 = await re.wsCli(wsUrl(p2.url), p2.authToken);
    is((await j2.waitType("hub.snapshot")).topics.some((t) => t.id === savedTopic.id), true);
    const rv = await waitFor(async () => {
      const v = await re.devView();
      return v.devices.some((d) => d.id === c2.deviceId && d.status === "online") ? v : false;
    }, 15_000);
    is(rv.hubId, origId);
    const disc = waitWsClosed(j2.ws);
    await re.enable(false);
    await disc;
    eq([await re.st("GET", "/api/topics", undefined, { token: c2.clientToken }),
      (await re.devView()).devices.some((d) => d.id === c2.deviceId)], [401, true]);
    await re.enable(true);
    is(await re.st("GET", "/api/topics", undefined, { token: c2.clientToken }), 200);
    await waitFor(() => re.hasEnv(c2.deviceId, true), 15_000);
  }, 45_000);

  it("handles legacy revocation, live rebinding, /api/devices/join, offline leave & role transitions", async () => {
    const [legId, legTok] = ["legacy-test-node", "legacy-test-exec-cred"];
    const f1 = await mkHub({ envTokens: { [legId]: legTok } });
    const legRoot = j(f1.dir, "legacy-ws");
    const node = await startEnvAgent({ hubUrl: f1.srv.envWsUrl, envId: legId,
      name: "old", rootDir: legRoot, authToken: legTok, reconnect: false });
    await waitFor(() => f1.hasEnv(legId, true), 15_000);
    is(await f1.st("DELETE", `${DEV}/${legId}`), 200);
    await waitFor(() => !f1.hasEnv(legId));
    eq([await rejectedEnvReg(f1.srv.envWsUrl, legId, legTok, legRoot),
      readJson<{ revokedIds?: string[] }>(f1.dir,
      "devices.json").revokedIds?.includes(legId)], [4001, true]);
    const port1 = f1.srv.port;
    await node.stop();
    await f1.close();
    const re1 = await mkHub({ stateDir: f1.dir, port: port1, envTokens: { [legId]: legTok } });
    eq([re1.hub.config.envTokens[legId], await rejectedEnvReg(re1.srv.envWsUrl,
      legId, legTok, legRoot), re1.hasEnv(legId)], [legTok, 4001, false]);
    await re1.close();

    const fb = await mkHub({ bindHost: false });
    const pB = fb.srv.port;
    is(fb.srv.host, "127.0.0.1");
    const openPrev = () => connectWsClient(`ws://127.0.0.1:${pB}/ws/computer-preview?topicId=root`,
      { token: ADMIN });
    let [cur, prev] = [await fb.wsCli(), await openPrev()];
    await cur.waitType("hub.snapshot");
    let devId: string | undefined;
    await each([0, 1], async () => {
      const c1 = Promise.all([waitWsClosed(cur.ws), waitWsClosed(prev.ws)]);
      await fb.enable(true);
      await waitFor(() => fb.srv.host === "0.0.0.0");
      await c1;
      eq([fb.srv.port, await fb.st("GET", "/api/topics")], [pB, 200]);
      const [netC, netP] = [await fb.wsCli(), await openPrev()];
      await netC.waitType("hub.snapshot");
      if (!devId) devId = (await fb.pair()).config.deviceId;
      const nv = await fb.devView();
      eq([nv.enabled, nv.devices.some((d) => d.id === devId)], [true, true]);
      const c2 = Promise.all([waitWsClosed(netC.ws), waitWsClosed(netP.ws)]);
      await fb.enable(false);
      await waitFor(() => fb.srv.host === "127.0.0.1");
      await c2;
      const sv = await fb.devView();
      eq([fb.srv.port, sv.enabled, sv.devices.some((d) => d.id === devId)], [pB, false, true]);
      [cur, prev] = [await fb.wsCli(), await openPrev()];
      await cur.waitType("hub.snapshot");
    });
    await fb.close();

    const host = await mkHub();
    await host.enable();
    const { invitation, token } = await host.invite("desk");
    [invitation.command, invitation.windowsCommand, invitation.agentInstructions,
      `${host.origin} ${token}`]
      .forEach((raw) => eq(parseDeviceJoinInput(raw), { hubUrl: host.origin, inviteToken: token }));
    const selfSrv = await startKuloHubServer(host.hub, { host: "127.0.0.1",
      port: 0, onJoinPeer: () => {} });
    registerCleanup(() => selfSrv.close());
    is((await createHubApiClient(selfSrv.url).post(`${DEV}/join`, { input: `${selfSrv.url} ${token}` })).status, 400);

    const cliDir = useTempDir("kulo-join-cli-");
    const [peerCfg, peerRoot] = [j(cliDir, "peer/connection.json"), j(cliDir, "peer-workspace")];
    let joinedCfg: DevicePeerConfig | undefined;
    const cliHub = await mkHub({
      stateDir: cliDir, bindHost: "127.0.0.1",
      serverOpts: { peerConfigPath: peerCfg, peerRootDir: peerRoot, onJoinPeer: (c) => { joinedCfg = c; } },
    });
    await seedKuloTicket(cliHub.hub, "local");
    const blk = await cliHub.api.post<{ code: string }>(`${DEV}/join`,
      { input: invitation.agentInstructions });
    eq([blk.status, blk.data.code], [409, "local_tasks_running"]);
    const invJ = await cliHub.api.post<{ id: string }>(`${DEV}/join`,
      { input: `${host.origin} ${"unused-test-invite".repeat(2)}`, force: true });
    is(invJ.status, 202);
    await waitFor(async () => (await cliHub.api.get<{ status: string }>(`${DEV}/role-transition?id=${invJ.data.id}`)).data.status === "failed");
    is((await cliHub.hub.getBoardSnapshot()).tickets.find((t) => t.id === "T-SHARED")?.status, "blocked");
    const okJ = await cliHub.api.post<{ id: string; status: string }>(`${DEV}/join`,
      { input: invitation.agentInstructions, force: true });
    eq([okJ.status, okJ.data], [202, expect.objectContaining({ targetRole: "joined",
      status: "switching" })]);
    await waitFor(() => Boolean(joinedCfg));
    mo((await cliHub.api.get(`${DEV}/role-transition?id=${okJ.data.id}`)).data,
      { id: okJ.data.id, status: "ready" });
    is((await cliHub.hub.getBoardSnapshot()).tickets.find((t) => t.id === "T-SHARED")?.status, "stopped");
    mo(readPeerConfig(peerCfg), { hubUrl: host.origin, deviceId: invitation.deviceId,
      rootDir: peerRoot });

    const [pDir, wDir] = [useTempDir("kulo-off-"), useTempDir("kulo-web-")];
    const offCfgPath = j(pDir, "connection.json");
    writeFile(j(wDir, "index.html"), "<!doctype html><title>Offline Peer Shell</title>");
    const offCfg = makePeerConfig({ hubUrl: "http://127.0.0.1:9", deviceId: "dev-off",
      name: "off", envToken: "e", clientToken: "c", rootDir: j(pDir, "ws"), localPort: undefined });
    savePeerConfig(offCfg, offCfgPath);
    let left = false;
    const offPeer = await startDevicePeer(offCfg, { port: 0, configPath: offCfgPath,
      authToken: "local-tok", webDistDir: wDir, allowLeave: true, onLeave: () => { left = true; } });
    registerCleanup(() => offPeer.close());
    const offApi = createHubApiClient(offPeer.url, "local-tok");
    const [html, offV] = [await offApi.get("/", NO_TOK), await offApi.get<DeviceInterconnectionView>(DEV)];
    eq([html.status, html.text.includes("Offline Peer Shell"), (await offApi.get(DEV,
      NO_TOK)).status, offV.status, offV.data.role, offV.data.canSwitchRole,
        offV.data.currentDeviceId,
      Boolean(offV.data.hubError), (await offApi.post(`${DEV}/leave`)).status],
      [200, true, 401, 200, "joined", true, "dev-off", true, 202]);
    await waitFor(() => left);
    is(readPeerConfig(offCfgPath), null);

    const [tDir, invT] = [useTempDir("kulo-trans-"), (await host.invite()).invitation];
    const tCfg = j(tDir, "peer/connection.json");
    const inpT = parseDeviceJoinInput(invT.agentInstructions);
    let failHub = false;
    const startHub = vi.fn(async () => {
      if (failHub) throw new Error("cannot start");
    });
    let peerDef = createDeferred();
    const startPeer = vi.fn(async () => {
      peerDef = createDeferred();
      return { ready: peerDef.promise };
    });
    const roles = new DeviceRoleTransitions({ configPath: tCfg, rootDir: tDir,
      startPeer, startHub });
    const j1 = roles.join(inpT, async () => {}, "confirmed-action");
    const j1Done = j1.start();
    await waitFor(() => startPeer.mock.calls.length === 1, 15_000);
    const [staged] = fs.readdirSync(`${tCfg}.pending`);
    eq([roles.lookup(j1.receipt.id)?.status, readPeerConfig(tCfg), fs.statSync(`${tCfg}.pending`).mode & 0o777,
      fs.statSync(j(`${tCfg}.pending`, staged!)).mode & 0o777], ["switching", null, 0o700, 0o600]);
    expect(() => roles.leave({} as DevicePeerConfig)).toThrow("正在切换");
    peerDef.reject(new Error("offline"));
    await j1Done;
    mo(j1.receipt, { status: "failed", error: expect.stringContaining("已恢复本机独立运行") });
    eq([startHub.mock.calls.length, readPeerConfig(tCfg)], [1, null]);

    const roles2 = new DeviceRoleTransitions({ configPath: tCfg, rootDir: tDir,
      startPeer, startHub });
    const retry = roles2.resumeJoin("confirmed-action", inpT.hubUrl, async () => {})!;
    const retryDone = retry.start();
    await waitFor(() => startPeer.mock.calls.length === 2, 15_000);
    peerDef.resolve();
    await retryDone;
    const savedCfg = readPeerConfig(tCfg)!;
    eq([retry.receipt.status, savedCfg.deviceId, fs.readdirSync(`${tCfg}.pending`)],
      ["ready", invT.deviceId, []]);

    failHub = true;
    const lv = roles2.leave(savedCfg);
    const lvDone = lv.start();
    await waitFor(() => startPeer.mock.calls.length === 3, 15_000);
    eq([lv.receipt.status, readPeerConfig(tCfg)?.deviceId], ["switching", invT.deviceId]);
    peerDef.resolve();
    await lvDone;
    mo(lv.receipt, { status: "failed", error: expect.stringContaining("已恢复原设备连接") });
    is(roles2.lookup(retry.receipt.id)?.status, "ready");
    failHub = false;
    const lv2 = roles2.leave(savedCfg);
    await lv2.start();
    eq([lv2.receipt.status, readPeerConfig(tCfg)], ["ready", null]);

    const [iA, iB] = [(await host.invite("A")).invitation, (await host.invite("B")).invitation];
    const rCfg = j(useTempDir("kulo-race-"), "peer/connection.json");
    const ops = [iA, iB].map((inv) => {
      const p = createDeferred();
      const [sp, sh] = [vi.fn(async () => ({ ready: p.promise })), vi.fn(async () => {})];
      const ch = new DeviceRoleTransitions({ configPath: rCfg, startPeer: sp,
        startHub: sh }).join(parseDeviceJoinInput(inv.agentInstructions), async () => {});
      return { ch, done: ch.start(), sp, sh, finish: () => p.resolve() };
    });
    await waitFor(() => ops.every((o) => o.sp.mock.calls.length === 1), 15_000);
    await each(ops, (o) => (o.finish(), o.done));
    eq([ops[0]!.ch.receipt.status, ops[1]!.ch.receipt.status, ops[1]!.sh.mock.calls.length,
      readPeerConfig(rCfg)?.deviceId], ["ready", "failed", 1, iA.deviceId]);
  }, 45_000);
});

describe("rich chat through real Hub and HTTP/WS", () => {
  it("paginates mixed history without overlap, refreshes submitted cards & validates query/auth", async () => {
    stubCleanEnv();
    const f = await mkHub({ bindHost: "127.0.0.1", enableLocalEnv: true,
      envTokens: { "rich-chat-node": NODE_TOK } });
    const { hub, api, st } = f;
    const other = await hub.createTopic("other");
    const rootId = hub.rootConversation.id;
    const expectedIds: number[] = [];
    const asset = hub.uploads.saveUpload({ name: "history.txt", mimeType: "text/plain",
      bytes: Buffer.from("history"), ownerId: "local" });
    hub.uploads.bindAttachments([asset], `conversation:${Number(rootId)}`, "local");
    const append = async (from: number, to: number) => {
      const ids = await hub.harness.commit(async (tx) => {
        const out: number[] = [];
        for (let i = from; i < to; i++) {
          const part: MessagePart = i === 91 ? { partId: `h-${i}`, type: "code",
            code: "const history = true;", language: "ts" }
            : i === 151 ? { partId: `h-${i}`, type: "file", assetId: asset.id } : { partId: `h-${i}`,
              type: "markdown", text: `h-${i}` };
          const data = { parts: [part], fallbackText: `h-${i}` } as ContentPublicationData & JsonObject;
          out.push(Number((await tx.appendEntry(ContentPublicationEntry, rootId, { data })).id));
        }
        return out;
      }, CTX);
      expectedIds.push(...ids);
    };
    await append(0, 5);
    const card = await hub.uiCards.show(makeUiFormCard("History"), { conversationId: Number(rootId),
      callId: "hc", topicId: "root" });
    expectedIds.push(card.sourceEntryId!);
    await append(5, 135);
    const oc = await hub.harness.conversation(other.conversationId as ConversationId, CTX);
    const oData = { parts: [{ partId: "o", type: "markdown", text: "other-topic-only" }],
      fallbackText: "other-topic-only" } as ContentPublicationData & JsonObject;
    await hub.harness.commit((tx) => tx.appendEntry(ContentPublicationEntry,
      oc!.id, { data: oData }), CTX);
    await append(135, 270);

    const ws = await f.wsCli();
    const snap = await ws.waitType("hub.snapshot");
    eq([snap.historyBefore! > card.sourceEntryId!, snap.messages.some((m) => m.id === card.sourceEntryId)],
      [true, false]);
    ws.send({ type: "topic.select", topicId: "root", requestId: "hs" });
    is((await ws.waitType("hub.messages")).historyBefore, snap.historyBefore);

    type Page = { messages: ChatDisplayItem[]; hasMore: boolean; beforeEntryId?: number };
    const all = [...snap.messages];
    let [before, pages, oldCardUrl] = [snap.historyBefore!, 0, ""];
    for (; pages < 10; pages++) {
      const pUrl = `${MSG}?before=${before}`;
      const r = await api.get<Page>(pUrl);
      is(r.status, 200);
      const ids = r.data.messages.map((m) => m.id);
      eq([ids, ids.every((id) => id < before), r.data.messages.length <= 120],
        [[...ids].sort((a, b) => a - b), true, true]);
      const ui = byType(r.data.messages, "ui").find((p) => p.cardId === card.cardId);
      if (ui) {
        oldCardUrl = pUrl;
        mo(ui, { card: { status: "ready", revision: 1 } });
      }
      all.unshift(...r.data.messages);
      if (!r.data.hasMore) {
        is(r.data.beforeEntryId, undefined);
        break;
      }
      expect(r.data.beforeEntryId!).toBeLessThan(before);
      before = r.data.beforeEntryId!;
    }
    const ids = all.map((m) => m.id);
    eq([pages >= 1 && pages < 10, ids, new Set(ids).size, JSON.stringify(all).includes("other-topic-only")],
      [true, expectedIds, ids.length, false]);
    mo(byType(all, "code")[0], { code: "const history = true;" });
    mo(byType(all, "file")[0], { asset });

    const inp: UiActionInput = { cardId: card.cardId, revision: 1, actionId: card.actions[0]!.id,
      values: { name: "sub" }, commandId: "sub-old" };
    const subR = await api.post<UiActionReceipt>(`/api/ui/cards/${card.cardId}/actions`, inp);
    is(subR.status, 200);
    mo(byType((await api.get<Page>(oldCardUrl)).data.messages, "ui")[0],
      { card: { ...subR.data.card,
      status: "submitted", committedState: inp.values } });
    await each(["", "?before=", "?before=0", "?before=-1", "?before=1.5", "?before=NaN",
      "?before=Infinity", "?before=9007199254740992", "?before=1%3Bdrop"],
      async (q) => is(await st("GET", `${MSG}${q}`), 400));
    await each([null, NODE_TOK], async (tok) => is(await st("GET", `${MSG}?before=${snap.historyBefore}`,
      undefined, { token: tok }), 401));
    const beg = await api.get<Page & import("@kulo/protocol").ThreadProjectionFields>(`${MSG}?before=1`);
    is(beg.status, 200);
    mo(beg.data, { conversationId: Number(rootId), messages: [], hasMore: false, streamEpoch: snap.streamEpoch,
      messagesRevision: expect.any(Number), liveRevision: expect.any(Number), privacyRevision: expect.any(Number) });
    expect(beg.data.messagesRevision).toBeGreaterThanOrEqual(snap.messagesRevision!);
    expect(beg.data.maxCommittedEntryId).toBeGreaterThanOrEqual(snap.maxCommittedEntryId!);
  });

  it.each(["root", "topic"] as const)("handles device-invite card, UI card CAS & grouped attachments in %s across reload",
    async (target) => {
    stubCleanEnv();
    const f = await mkHub({ bindHost: "127.0.0.1", enableLocalEnv: true });
    const { hub, api, st, settled, on } = f;
    const topic = target === "root" ? { id: "root", conversationId: Number(hub.rootConversation.id) } : await hub.createTopic("sub");
    const priv = "private-test-device-label";
    if (target === "topic") {
      hub.connectionManager.rememberSecrets([priv]);
      is(await st("PATCH", `${DEV}/local`, { name: `room ${priv}` }), 200);
    }
    const bef = await f.devView();
    on([
      () => toolTurn("tool_search", { query: "kulo_device_invite", limit: 3 }),
      (ctx) => (is(collectContextTools(ctx).has("kulo_device_invite"),
        true), toolTurn("kulo_device_invite")),
      (ctx) => (mo(allToolResults(ctx, "kulo_device_invite")[0], { content: [{ type: "text",
        text: '{"status":"shown"}' }] }), textTurn("copied")),
    ]);
    await hub.sendUserMessage("invite", { topicId: topic.id });
    const invDone = await settled(topic.id, (v) => v.messages.some((m) => m.text === "copied"));
    const invCard = byType(invDone.messages, "device-invitation")[0];
    eq(invCard, { type: "device-invitation", partId: expect.any(String), hubId: bef.hubId,
      hubName: hub.connectionManager.redact(bef.hubName) });
    eq([JSON.stringify(invDone.messages).includes(priv), (await f.devView()).enabled],
      [false, bef.enabled]);

    const vis: string[][] = [];
    let shown!: UiCardSnapshot;
    on([
      (ctx) => (vis.push([...collectContextTools(ctx)]), toolTurn("kulo_ui_show",
        makeUiFormCard() as unknown as Rec)),
      async (ctx) => {
        vis.push([...collectContextTools(ctx)]);
        shown = (await hub.uiCards.snapshot(topic.conversationId))[0]!;
        return toolTurn("kulo_ui_update", { card_id: shown.cardId, revision: shown.revision,
          ...makeUiFormCard("Updated") });
      },
      () => textTurn("choose"),
    ]);
    const ws = await f.wsCli();
    await ws.waitType("hub.snapshot");
    await sendAck(ws, { topicId: topic.id, content: "card", requestId: "cc" });
    const init = await settled(topic.id, (v) => byType(v.messages, "ui").some((p) => p.card?.revision === 2));
    eq(vis[0], expect.arrayContaining(["kulo_ui_show", "tool_search"]));
    eq(vis[1], expect.arrayContaining(["kulo_ui_show", "kulo_ui_update"]));
    const uiParts = byType(init.messages, "ui");
    const card = uiParts[0]!.card!;
    eq([uiParts.length, card.title, card.revision, card.originConversationId],
      [1, "Updated", 2, topic.conversationId]);
    let actCalls = 0;
    on((ctx) => (actCalls++, has(ctx.messages, "from-card"), textTurn("continued")));
    const actUrl = `/api/ui/cards/${card.cardId}/actions`;
    const actIn: UiActionInput = { cardId: card.cardId, revision: 2, actionId: card.actions[0]!.id,
      values: { name: "from-card" }, commandId: "ui-cmd" };
    is(await st("POST", actUrl, { ...actIn, originConversationId: topic.conversationId + 1000 }), 400);
    const actR = await api.post<UiActionReceipt>(actUrl, actIn);
    eq([actR.status, actR.data.status, actR.data.revision], [200, "submitted", 3]);
    const afterAct = await settled(topic.id, (v) => v.messages.some((m) => m.text.includes("continued")) && byType(v.messages,
      "ui").some((p) => p.card?.status === "submitted"));
    is(afterAct.messages.some((m) => m.text.startsWith('{"type":"kulo.ui.action"')), false);
    mo((await api.post(actUrl, actIn)).data, { ...actR.data, deduplicated: true });
    const conf = await api.post<{ code: string }>(actUrl, { ...actIn, commandId: "stale" });
    eq([actCalls, conf.status, conf.data.code, (await api.get(`/api/ui/cards/${card.cardId}`)).data],
      [1, 409, "ui_revision_conflict", { card: actR.data.card }]);

    const wsDir = j(f.dir, "workspace");
    writeFile(j(wsDir, "first.txt"), "first");
    writeFile(j(wsDir, "second.txt"), "second");
    const pend = createGate();
    on([
      () => toolTurn("tool_search", { query: "kulo_publish_asset", limit: 3 }),
      () => fauxAssistantMessage([fauxToolCall("kulo_publish_asset", { path: "first.txt",
        caption: "one" }), fauxToolCall("kulo_publish_asset", { path: "second.txt",
        caption: "two" })], { stopReason: "toolUse" }),
      async () => (await pend.promise, textTurn("sent-files")),
    ]);
    await hub.sendUserMessage("files", { topicId: topic.id });
    let [respId, pubIds] = [0, [] as number[]];
    try {
      await waitFor(async () => {
        const v = await hub.getTopicView(topic.id);
        const ps = v.messages.filter((m) => m.parts?.some((p) => p.type === "file"));
        if (ps.length !== 2) return false;
        respId = v.messages.findLast((m) => m.role === "user")!.id;
        pubIds = ps.map((m) => m.id);
        eq(ps.map((m) => m.responseId), [respId, respId]);
        mo(v.live, { busy: true, responseId: respId });
        return true;
      });
    } finally {
      pend.resolve();
    }
    const done = await settled(topic.id, (v) => v.messages.some((m) => m.text === "sent-files"));
    eq(byType(done.messages, "file").map((p) => p.caption), ["one", "two"]);
    const hist = await hub.getTopicHistory(topic.id, done.messages.at(-1)!.id + 1);
    eq(hist.messages.filter((m) => pubIds.includes(m.id)).map((m) => m.responseId),
      [respId, respId]);

    await f.close();
    const re = await mkHub({ stateDir: f.dir, bindHost: "127.0.0.1", enableLocalEnv: true });
    const rv = await re.hub.getTopicView(topic.id);
    eq(byType(rv.messages, "device-invitation"), [invCard]);
    mo(byType(rv.messages, "ui")[0], { card: actR.data.card });
    mo((await re.api.post(actUrl, actIn)).data, { ...actR.data, deduplicated: true });
    eq([rv.messages.filter((m) => pubIds.includes(m.id)).map((m) => m.responseId),
      rv.messages.find((m) => m.text === "sent-files")?.responseId], [[respId, respId], respId]);
  });

  it("enforces publication ordering, media cookies, cross-device sharing & private draft isolation", async () => {
    stubCleanEnv();
    const f = await mkHub({ bindHost: "127.0.0.1", enableLocalEnv: true,
      envTokens: { "rich-chat-node": NODE_TOK } });
    const { hub, api, st, settled, on } = f;
    writeFile(j(f.dir, "workspace", "result.txt"), "ready artifact");
    writeFile(j(f.dir, "private-state.txt"), "sibling");
    const origSave = hub.uploads.saveUploadStream.bind(hub.uploads);
    vi.spyOn(hub.uploads, "saveUploadStream").mockImplementationOnce(async (i) => {
      await new Promise((r) => setTimeout(r, 35));
      return origSave(i);
    });
    on([
      () => toolTurn("tool_search", { query: "kulo_publish_asset", limit: 3 }),
      () => fauxAssistantMessage([fauxToolCall("kulo_publish_asset", { path: "result.txt" }),
        fauxToolCall("kulo_ui_show", makeUiFormCard() as unknown as Rec)],
          { stopReason: "toolUse" }),
      () => textTurn("ready"),
    ]);
    await hub.sendUserMessage("pub");
    const v1 = await settled("root", (v) => byType(v.messages, "file").length > 0 && byType(v.messages,
      "ui").length > 0);
    eq(parts(v1.messages).filter((p) => p.type === "file" || p.type === "ui").map((p) => p.type),
      ["file", "ui"]);
    is((await api.get(byType(v1.messages, "file")[0]!.asset!.url)).text, "ready artifact");

    on([
      () => fauxAssistantMessage([fauxToolCall("kulo_publish_asset", { path: j(f.dir,
        "private-state.txt") }), fauxToolCall("kulo_ui_show", makeUiFormCard("Next") as unknown as Rec)],
        { stopReason: "toolUse" }),
      () => textTurn("blocked"),
    ]);
    await hub.sendUserMessage("protected");
    const v2 = await settled("root", (v) => v.messages.some((m) => m.text.includes("blocked")));
    const pubR = allToolResults(await hub.rootConversation.context(CTX),
      "kulo_publish_asset").at(-1)!;
    eq([byType(v2.messages, "file").length, byType(v2.messages, "ui").length,
      pubR.isError, JSON.stringify(pubR.content).includes("资源必须位于当前工作区内")], [1, 2, true, true]);

    const att = await f.upload("s.txt", "abcdefghij");
    const ms = await api.post(MS);
    const cookie = ms.headers.get("set-cookie")!.split(";")[0]!;
    has(ms.headers.get("set-cookie"), "HttpOnly; SameSite=Strict");
    const ckOpt = { token: null, headers: { cookie } };
    const [hd, rg] = [await api.request("HEAD", att.url, ckOpt), await api.get(att.url,
      { token: null, headers: { cookie, range: "bytes=2-5" } })];
    eq([(await api.get(att.url, ckOpt)).text, hd.status, hd.headers.get("content-length"),
      hd.text, rg.status, rg.headers.get("content-range"), rg.text, await wsUpgradeStatus(f.srv.clientWsUrl, { cookie })],
      ["abcdefghij", 200, "10", "", 206, "bytes 2-5/10", "cdef", 401]);
    await f.check([
      ["POST", "/api/uploads", 401, undefined, ckOpt], ["GET", "/api/settings",
        401, undefined, ckOpt], ["POST", MS, 401, undefined, ckOpt],
      ["POST", `${MS}?token=${ADMIN}`, 401, undefined, NO_TOK], ["POST", MS,
        403, undefined, { headers: { origin: "https://invalid.example" } }],
    ]);
    await each([null, NODE_TOK], (tok) => f.check([
      ["GET", att.url, 401, undefined, { token: tok }], ["POST", MS, 401, undefined,
        { token: tok }], ["GET", `/api/uploads/${att.id}/meta`, 401, undefined, { token: tok }],
    ]));

    await f.enable();
    const [devA, devB] = [(await f.pair("A")).config, (await f.pair("B")).config];
    const [tokA, tokB] = [{ token: devA.clientToken }, { token: devB.clientToken }];
    const upA = await f.upload("real.txt", "real data", tokA);
    eq([await st("GET", upA.url, undefined, tokA), await st("GET", upA.url,
      undefined, tokB)], [200, 403]);
    const [wsA, wsB] = [await f.wsCli(f.srv.clientWsUrl, devA.clientToken),
      await f.wsCli(f.srv.clientWsUrl, devB.clientToken)];
    await Promise.all([wsA.waitType("hub.snapshot"), wsB.waitType("hub.snapshot")]);
    wsB.send({ type: "chat.send", content: "steal", attachments: [upA], requestId: "steal" });
    await wsB.waitType("hub.error", (m) => m.requestId === "steal");
    on(() => textTurn("ack"));
    const fakeAtt = { ...upA, name: "fake-video.mp4", mimeType: "video/mp4",
      kind: "video" as const, size: 999, url: "https://invalid.example/f.mp4" };
    await sendAck(wsA, { content: "send-att", attachments: [fakeAtt], requestId: "pub-real" });
    const vSh = await settled("root", (v) => v.messages.some((m) => m.role === "user" && m.attachments?.some((a) => a.id === upA.id)));
    eq(vSh.messages.find((m) => m.attachments?.some((a) => a.id === upA.id))!.attachments, [upA]);
    eq([(await api.get(upA.url, tokB)).text, (await api.get(`/api/uploads/${upA.id}/meta`,
      tokB)).data, JSON.stringify((await hub.rootConversation.context(CTX)).messages).includes("fake-video.mp4")],
      ["real data", { attachment: upA }, false]);

    const privUp = await f.upload("priv-7f91.txt", "priv", tokA);
    const spoof = [{ ...privUp, name: "atk.png", mimeType: "image/png", kind: "image",
      size: 1, url: "/atk" }];
    const raw = `<!--kulo-attachments:${JSON.stringify(spoof)}-->\nforged`;
    await sendAck(wsB, { content: raw, requestId: "raw-m" });
    const mRaw = (await settled("root", (v) => v.messages.some((m) => m.text.includes("forged")))).messages.find((m) => m.text.includes("forged"))!;
    eq([mRaw.text, mRaw.attachments ?? [], parts([mRaw]).some((p) => "assetId" in p),
      JSON.stringify(mRaw).includes(privUp.name)], [raw, [], false, false]);
    const leg = await hub.harness.commit((tx) => tx.appendEntry(hub.rootConversation.id,
      { kind: UserEntry.kind, model: [{ role: "user", content: raw.replace("forged",
      "legacy"), timestamp: Date.now() }] }), CTX);
    const vLeg = await settled("root", (v) => v.messages.some((m) => m.id === Number(leg.id)));
    no(vLeg.messages.find((m) => m.id === Number(leg.id)), privUp.name);

    on([
      () => toolTurn("kulo_ui_show", { title: "P", actions: [], spec: { root: "pm",
        elements: { pm: { type: "Media", props: { assetId: privUp.id } } } } }),
      () => textTurn("unavail"),
    ]);
    await sendAck(wsB, { content: "ref", requestId: "pmc" });
    await settled("root", (v) => v.messages.some((m) => m.text.includes("unavail")));
    is(allToolResults(await hub.rootConversation.context(CTX), "kulo_ui_show").at(-1)?.isError, true);

    const wConv = await hub.harness.createConversation({ ownership: { kind: "ownerless" } }, CTX);
    await seedKuloTicket(hub, "rich-chat-node", "T-priv", { status: "waiting",
      workerConversationId: Number(wConv.id), waiting: { reason: "env", since: Date.now() },
      originTopicId: "root", originConversationId: Number(hub.rootConversation.id) });
    wsB.send({ type: "ticket.steer", ticketId: "T-priv", text: "steal", attachments: [privUp],
      commandId: "steal-s" });
    const steerOut = await wsB.waitForJson<HubToClientMessage>((m) => (m.type === "hub.ack" || m.type === "hub.error") && m.commandId === "steal-s");
    const snapSt = await hub.harness.snapshot(KuloStateDoc, CTX);
    eq([steerOut.type, snapSt!.tickets["T-priv"]!.resumeAttachmentIds,
      snapSt!.processedCommands?.["steal-s"],
      await st("GET", privUp.url, undefined, tokB), hub.uploads.getUpload(privUp.id)!.record.referenceScopes],
      ["hub.error", undefined, undefined, 403, []]);
  }, 45_000);
});

describe("capability workflow & multi-device skill worker resolution", () => {
  it("onboards, configures, isolates secrets, recovers Worker media waits & confirms remove", async () => {
    const f1 = await mkHub({ bindHost: "127.0.0.1", enableLocalEnv: true, withTitleRouter: true });
    const [h1, sa1] = [f1.hub, f1.hub.settingsAssistant];
    const tmpl = (await h1.listProviders())[0]!;
    vi.spyOn(h1, "listProviders").mockResolvedValue([
      { ...tmpl, id: "api-image-source", name: "img-src", builtin: false, authenticated: true,
        authType: "api_key", baseUrl: "https://images.example/v1" },
      { ...tmpl, id: "api-sub-source", builtin: false, authenticated: true,
        authType: "oauth", baseUrl: "https://sub.example/v1" },
    ]);
    const transcripts: string[] = [];
    let ph = 0;
    f1.on((ctx) => (transcripts.push(JSON.stringify(ctx)), ++ph === 1 ? toolTurn("kulo_capabilities_read") : textTurn("which-img")), true);
    await sa1.send("添加图像模型", SET_CTX, "img-onboard");
    await waitFor(async () => ph >= 2 && !(await sa1.getSnapshot()).live.busy);
    const tr = transcripts.at(-1)!;
    [
      "grounded in user-supplied docs", "The Image Settings form and right-hand chat share one server draft",
      "never guessed from model names", "credentialProviders", "api-image-source",
        "credentialProviderId", "adding a key never auto-enables paid generation",
    ].forEach((s) => has(tr, s));
    no(tr, "GPT Image 2.6可用GIF");
    const ws1 = await h1.getCapabilitiesSnapshot(SET_CTX.clientId);
    mo(ws1.imageSetup?.providers.find((p) => p.id === "api-sub-source"), { authType: "oauth",
      imageSupported: false });
    eq((await h1.capabilities.snapshot()).capabilities, []);

    let [genCount, gate] = [0, undefined as Promise<void> | undefined];
    const imgSrv = await createMockHttpServer({
      "POST /v1/images/generations": async (req) => (genCount++, is(req.headers.authorization,
        `Bearer ${IMG_KEY}`), await gate, { data: [{ b64_json: TINY_PNG_B64 }] }),
      "*": () => ({ id: "gpt-image-2.6-flare", data: [{ id: "gpt-image-2.6-flare" }] }),
    });
    const cfgPayload = { name: "img", adapter: "openai-image", modelId: "gpt-image-2.6-flare",
      baseUrl: `${imgSrv.url}/v1`, allowTaskGeneration: true };
    ph = 0;
    f1.on((ctx) => (transcripts.push(JSON.stringify(ctx)), ++ph === 1 ? toolTurn("kulo_capabilities_read") : ph === 2 ? toolTurn("kulo_capability_configure",
      { config: JSON.stringify(cfgPayload) }) : textTurn("need-key")), true);
    await sa1.send("添加生图", SET_CTX, "setup-once");
    const setup = await waitFor(async () => (await sa1.getSnapshot()).actions.find(a => a.requiresConfirmation && a.title === "添加能力"));
    eq((await h1.capabilities.snapshot()).capabilities.length, 0);
    await sa1.decide(setup.id, "confirm", SET_CTX.clientId);
    await waitFor(async () => !(await sa1.getSnapshot()).live.busy && (await h1.capabilities.snapshot()).capabilities.length === 1);
    const ws2 = await h1.getCapabilitiesSnapshot(SET_CTX.clientId);
    eq(ws2.skills.map((s) => s.id), ["genui-cards", "interactive-html"]);
    expect((await h1.skills.catalog("chat", { capabilities: [], mediaKinds: ["image"] })).map((s) => s.id)).toContain("image-generation");
    const pendingIn = ws2.inputs.find((i) => i.status === "pending")!;
    await f1.check([["GET", "/api/capabilities", 401, undefined, NO_TOK], ["POST",
      `/api/capabilities/inputs/${pendingIn.id}`, 403, { clientId: "other", secret: IMG_KEY }]]);
    const saved = await f1.api.post(`/api/capabilities/inputs/${pendingIn.id}`,
      { clientId: SET_CTX.clientId, secret: IMG_KEY });
    eq([saved.status, saved.text.includes(IMG_KEY), (await h1.getCapabilitiesSnapshot("other")).inputs],
      [200, false, []]);
    const cap = ws2.capabilities[0]!;
    await h1.capabilities.check(cap.id);
    is(genCount, 0);

    ph = 0;
    f1.on((ctx) => {
      transcripts.push(JSON.stringify(ctx));
      if (ph === 0 && !collectContextTools(ctx).has("kulo_media_capabilities")) return toolTurn("tool_search",
        { query: "kulo_media_capabilities", limit: 3 });
      return ++ph === 1 ? toolTurn("kulo_media_capabilities") : ph === 2 ? toolTurn("kulo_generate_image",
        { operation_id: "hero-v1", capability_id: cap.id, prompt: "flower" }) : textTurn(ph === 3 ? "submitted" : "[COORDINATOR_OK]");
    }, true);
    await h1.sendUserMessage("draw", { requestId: "img-chat" });
    await waitFor(async () => (await h1.mediaJobs.list()).some((m) => m.status === "completed" && Boolean(m.deliveredAt)));
    const j1 = (await h1.mediaJobs.list())[0]!;
    const rep = await h1.mediaJobs.create({ operationId: "hero-v1", capabilityId: cap.id,
      kind: "image", prompt: "flower", source: j1.source });
    eq([j1.assets[0]?.kind, rep.id, genCount], ["image", j1.id, 1]);
    await f1.settled("root", (v) => ph >= 4 && byType(v.messages, "image").some((p) => p.assetId === j1.assets[0]?.id));
    eq([JSON.stringify(await h1.getCapabilitiesSnapshot(SET_CTX.clientId)).includes(IMG_KEY),
      transcripts.join("\n").includes(IMG_KEY)], [false, false]);

    const g = createGate();
    gate = g.promise;
    const f2 = await mkHub({
      bindHost: "127.0.0.1", enableLocalEnv: true, withTitleRouter: true,
      roles: {}, externalClients: {},
    });
    const [h2, sa2] = [f2.hub, f2.hub.settingsAssistant];
    const c2 = await h2.capabilities.configure({ commandId: "ic", ...cfgPayload });
    const ci = await h2.capabilities.requestInput(c2.id, "secret", SET_CTX.clientId);
    await h2.capabilities.submitInput(ci.id, SET_CTX.clientId, { secret: IMG_KEY });
    let wp = 0;
    const mainIn: TranscriptContext[] = [];
    f2.on(async (ctx) => {
      mainIn.push(ctx);
      return textTurn("ack");
    }, true);
    installMockExternalWorker(h2, {
      onRun: async (x) => {
        if (++wp === 1) {
          const cur = (await h2.inspectTicketDetail(x.req.taskId)).ticket;
          const jb = await h2.mediaJobs.create({
            operationId: "w-ref-v1", capabilityId: c2.id, kind: "image", prompt: "leaf",
            source: { topicId: cur.originTopicId, conversationId: cur.workerConversationId!, ticketId: cur.id, runEpoch: cur.runEpoch },
          });
          await h2.harness.commit(async (tx) => {
            const live = (await tx.doc(KuloStateDoc)).tickets[x.req.taskId];
            if (live) live.waiting = { reason: "external", since: Date.now(), detail: "wait", externalJobIds: [jb.id] };
          }, CTX);
          x.finish("completed");
          return;
        }
        const cur = (await h2.inspectTicketDetail(x.req.taskId)).ticket;
        const job = (await h2.mediaJobs.list())[0]!;
        const ast = job.assets[0]!;
        writeFile(j(cur.workspaceDir, "reference.png"), h2.uploads.readUploadBytes(h2.uploads.getUpload(ast.id)!));
        await x.callHubTool(h2, "kulo_task_report", { state: "ready", summary: "done" });
        x.finish("completed");
      },
    });
    const developer = await saveFixtureMember(h2, "Developer");
    const tk = await h2.dispatchTicket({ commandId: "wm", title: "asset", goal: "gen",
      scope: "task", memberId: developer.id });
    const wt = await waitForTicketStatus(h2, tk.id, "waiting", { timeoutMs: 20_000 });
    const wj = (await h2.mediaJobs.list())[0]!;
    eq([wt.runEpoch >= wj.source.runEpoch!, wt.waiting?.externalJobIds?.includes(wj.id)], [true, true]);
    g.resolve();
    const comp = await waitForTicketStatus(h2, tk.id, "ready", { timeoutMs: 20_000 });
    const asset = (await h2.mediaJobs.get(wj.id)).assets[0]!;
    eq([comp.runEpoch > wj.source.runEpoch!, fs.readFileSync(j(comp.workspaceDir, "reference.png")), genCount, wp], [true, TINY_PNG, 2, 2]);
    await waitFor(async () => Boolean((await h2.mediaJobs.get(wj.id)).deliveredAt) && mainIn.some((c) => JSON.stringify(c).includes(asset.id)) && !(await h2.getTopicView("root")).live.busy, 20_000);
    const scopes = h2.uploads.getUpload(asset.id)!.record.referenceScopes;
    const rootImgs = async () => byType((await h2.getTopicView("root")).messages, "image").length;
    eq([scopes.includes(`ticket:${tk.id}`), scopes.includes(`conversation:${Number(h2.rootConversation.id)}`),
      await rootImgs()], [true, false, 0]);

    let [rp, inspImg, beforePub] = [0, undefined as unknown, -1];
    f2.on(async (ctx) => {
      if (++rp === 1) return toolTurn("kulo_inspect_asset", { asset_id: asset.id });
      if (rp === 2) {
        inspImg = allToolResults(ctx, "kulo_inspect_asset").at(-1)?.content.find((p) => p.type === "image");
        beforePub = await rootImgs();
        return toolTurn("kulo_publish_asset", { asset_id: asset.id });
      }
      return textTurn("published");
    }, true);
    await h2.sendUserMessage("inspect", { requestId: "rev-w" });
    await f2.settled("root", () => rp >= 3);
    eq([inspImg, beforePub, await rootImgs(), (await h2.harness.snapshot(KuloStateDoc,
      CTX))?.workerArtifacts?.[tk.id]], [{ type: "image", data: TINY_PNG_B64,
        mimeType: "image/png" }, 0, 1, []]);

    let rmP = 0;
    f2.on((ctx) => {
      if (rmP === 1 && !collectContextTools(ctx).has("kulo_capability_manage")) return toolTurn("tool_search",
        { query: "kulo_capability_manage", limit: 3 });
      return ++rmP === 1 ? toolTurn("kulo_capabilities_read") : rmP === 2 ? toolTurn("kulo_capability_manage",
        { action: "remove", id: c2.id }) : textTurn("confirm");
    }, true);
    sa2.updateContext(SET_CTX);
    await sa2.send("移除", SET_CTX, "rm-media");
    const act = await waitFor(async () => {
      const s = await sa2.getSnapshot();
      return !s.live.busy ? s.actions.find((a) => a.status === "pending") : false;
    });
    await expect(sa2.decide(act.id, "confirm", "foreign-client")).rejects.toThrow("另一台浏览器");
    await sa2.decide(act.id, "confirm", SET_CTX.clientId);
    await sa2.decide(act.id, "confirm", SET_CTX.clientId);
    eq((await h2.capabilities.snapshot()).capabilities, []);
  }, 60_000);

  it.skipIf(!NATIVE_WORKERS)("gates Skills by Computer Use toggles", async () => {
    stubCleanEnv();
    stubEnv({ KULO_COMPUTER_USE: "browser,desktop" });
    const runSkillHub = async () => {
      const reqs: TranscriptContext[] = [];
      let mainOps: Array<{ name: string; args: Rec }> = [];
      let mainStep = 0;
      const extReqs: Array<Parameters<NonNullable<Parameters<typeof installMockExternalWorker>[1]["onRun"]>>[0]["req"]> = [];
      let workerFn: (x: Parameters<NonNullable<Parameters<typeof installMockExternalWorker>[1]["onRun"]>>[0]) => Promise<void> = async (x) => {
        await x.callHubTool(f.hub, "kulo_task_report", { state: "ready", summary: "done" });
        x.finish("completed");
      };
      const f = await mkHub({
        bindHost: "127.0.0.1", enableLocalEnv: true,
        roles: {}, externalClients: {},
        respond: (ctx) => {
          reqs.push(ctx);
          return mainOps[mainStep] ? toolTurn(mainOps[mainStep]!.name, mainOps[mainStep++]!.args) : textTurn("ack");
        },
      });
      const member = await saveFixtureMember(f.hub);
      f.hub.connectionManager.rememberSecrets(["false"]);
      installMockExternalWorker(f.hub, {
        onRun: async (x) => {
          extReqs.push(x.req);
          await workerFn(x);
        },
      });
      const ws = j(f.dir, "project");
      writeJson(j(ws, "package.json"), { name: "skill-flow", private: true });
      let projId: string | undefined;
      const askMain = async (reqId: string, nextOps: typeof mainOps) => {
        [mainOps, mainStep] = [nextOps, 0];
        await f.hub.sendUserMessage(`ask-${reqId}`, { requestId: reqId });
        await f.hub.rootConversation.waitForIdle(CTX);
        const all = allToolResults(await f.hub.rootConversation.context(CTX), "kulo_skill_read");
        return all.slice(-nextOps.length);
      };
      const disp = async (cmdId: string, fn: typeof workerFn) => {
        workerFn = fn;
        const tk = projId
          ? await f.hub.dispatchTicket({ commandId: cmdId, title: "S", goal: "G",
            scope: "P", memberId: member.id, projectId: projId })
          : await createProjectAndDispatch(f.hub, ws, { tag: cmdId, memberId: member.id }).then((r) => ((projId = r.project.id), r.card));
        await waitForTicketStatus(f.hub, tk.id, "ready", { timeoutMs: 15_000, requireClean: true });
        return { ticket: (await f.hub.inspectTicketDetail(tk.id)).ticket };
      };
      return { ...f, reqs, extReqs, askMain, disp };
    };

    const h1 = await runSkillHub();
    const mr1 = await h1.askMain("sk-main-on", [
      { name: "kulo_skill_read", args: { id: "browser-automation" } },
      { name: "kulo_skill_read", args: { id: "desktop-automation", resource: "references/macos.md" } },
      { name: "kulo_skill_read", args: { id: "interactive-html" } },
    ]);
    ["browser-automation", "desktop-automation", "interactive-html"].forEach((id) => is(hasSkill(h1.reqs[0]!, id), true));
    ["image-generation", "video-generation"].forEach((id) => is(hasSkill(h1.reqs[0]!, id), false));
    eq([mr1.length, mr1.every((r) => !r.isError)], [3, true]);

    let r1Mat: { id?: string; bundle?: { sourceDir: string } | null; content?: string } = {};
    let r1List: { skills?: Array<{ id: string }> } = {};
    await h1.disp("sk-on", async (x) => {
      r1List = await x.callHubTool(h1.hub, "kulo_skill", { action: "list" }) as { skills?: Array<{ id: string }> };
      const htmlRead = await x.callHubTool(h1.hub, "kulo_skill", { action: "read", id: "interactive-html" }) as { content: string };
      is(htmlRead.content.includes("interactive-html"), true);
      r1Mat = await x.callHubTool(h1.hub, "kulo_skill", { action: "materialize", id: "interactive-html" }) as {
        id?: string; bundle?: { sourceDir: string } | null; content?: string;
      };
      await x.callHubTool(h1.hub, "kulo_task_report", { state: "ready", summary: "done" });
      x.finish("completed");
    });
    const e1 = h1.extReqs.at(-1)!;
    eq([
      e1.browserPoolEnabled, e1.desktopEnabled,
      e1.enabledMcpTools?.includes("kulo_browser"), e1.enabledMcpTools?.includes("kulo_desktop"), e1.enabledMcpTools?.includes("kulo_skill"),
      r1List.skills?.some((s) => s.id === "interactive-html"),
      r1Mat.id, Boolean(r1Mat.bundle?.sourceDir && fs.existsSync(j(r1Mat.bundle.sourceDir, "SKILL.md"))),
      (e1.skillBundlePaths ?? []).length > 0,
    ], [true, true, true, true, true, true, "interactive-html", true, true]);

    // Finish the automatic worker relay before revoking its computer grant.
    await waitFor(() => h1.reqs.length >= 5, 5000);
    await h1.hub.rootConversation.waitForIdle(CTX);
    const bef = await h1.hub.getCapabilitiesSnapshot();
    const putR = await h1.api.put<{ computerUse: unknown }>("/api/capabilities/computer-use",
      { browserEnabled: false, desktopEnabled: false, expectedRevision: bef.revision,
      commandId: "cu-off" });
    eq([bef.computerUse, putR.status, putR.data.computerUse, (await h1.hub.rootConversation.agent(CTX)).callable.map((t) => t.name).includes("kulo_browser")],
      [{ browserEnabled: true, desktopEnabled: true }, 200, { browserEnabled: false,
        desktopEnabled: false }, false]);
    const mrOff = await h1.askMain("sk-main-off", [
      { name: "kulo_skill_read", args: { id: "browser-automation" } },
      { name: "kulo_skill_read", args: { id: "desktop-automation" } },
    ]);
    const lastMainOff = h1.reqs.at(-1)!;
    eq([hasSkill(lastMainOff, "interactive-html"), hasSkill(lastMainOff, "browser-automation"),
      hasSkill(lastMainOff, "desktop-automation"), mrOff.every((r) => r.isError)],
      [true, false, false, true]);

    let browserDenied = false;
    let desktopDenied = false;
    await h1.disp("sk-off", async (x) => {
      browserDenied = await x.callHubTool(h1.hub, "kulo_browser", { action: "list" }).then(() => false, () => true);
      desktopDenied = await x.callHubTool(h1.hub, "kulo_desktop", { action: "status" }).then(() => false, () => true);
      await x.callHubTool(h1.hub, "kulo_task_report", { state: "ready", summary: "done" });
      x.finish("completed");
    });
    const eOff = h1.extReqs.at(-1)!;
    eq([
      eOff.browserPoolEnabled, eOff.desktopEnabled,
      eOff.enabledMcpTools?.includes("kulo_browser") ?? false,
      eOff.enabledMcpTools?.includes("kulo_desktop") ?? false,
      browserDenied, desktopDenied,
    ], [false, false, false, false, true, true]);
  }, 60_000);

  it("resolves orchestrator multi-device Skills when online & denies on disconnect", async () => {
    stubCleanEnv();
    stubEnv({ KULO_COMPUTER_USE: "browser,desktop" });
    const reqs: TranscriptContext[] = [];
    const f = await mkHub({
      bindHost: "127.0.0.1", enableLocalEnv: true, envTokens: { "device-macbook": "mb-tok",
        "device-macmini": "mm-tok" },
      respond: (ctx, c) => (reqs.push(ctx), c.index === 0 ? toolTurn("kulo_skill_read",
        { id: "desktop-automation" })
        : c.index === 1 ? toolTurn("kulo_skill_read", { id: "desktop-automation",
          resource: "references/macos.md" })
        : c.index === 2 ? textTurn("multi-ok") : c.index === 3 ? toolTurn("kulo_skill_read",
          { id: "desktop-automation" }) : textTurn("off-err")),
    });
    const mkAgent = (envId: string, name: string, authToken: string) => {
      const rootDir = j(f.dir, envId);
      fs.mkdirSync(rootDir, { recursive: true });
      return startEnvAgent({ hubUrl: f.srv.envWsUrl, envId, name, rootDir, authToken,
        capabilities: ["agent-browser", "agent-desktop"], reconnect: false });
    };
    const [mb, mm] = await Promise.all([mkAgent("device-macbook", "Macbook",
      "mb-tok"), mkAgent("device-macmini", "MacMini", "mm-tok")]);
    await waitFor(() => f.hasEnv("device-macbook", true) && f.hasEnv("device-macmini", true));

    await f.hub.sendUserMessage("看看 computer use 在 Macbook 和 MacMini 上是否有效",
      { source: { deviceId: "device-macbook", name: "Macbook", kind: "computer" },
      requestId: "m1" });
    await f.hub.rootConversation.waitForIdle(CTX);
    const sr1 = allToolResults(await f.hub.rootConversation.context(CTX), "kulo_skill_read");
    const txt = sr1.map(toolResultText).join("\n");
    eq([hasSkill(reqs[0]!, "desktop-automation"), hasSkill(reqs[0]!, "browser-automation"),
      sr1.length, sr1[0]?.isError, sr1[1]?.isError, txt.includes("设置 → 系统权限"),
        txt.includes('state: "blocked"')],
      [true, true, 2, false, false, true, true]);

    await Promise.all([mb.stop(), mm.stop()]);
    await waitFor(() => !f.hasEnv("device-macbook", true) && !f.hasEnv("device-macmini", true));
    await f.hub.sendUserMessage("在 Macbook 和 MacMini 上检查桌面自动化", { requestId: "m2" });
    await f.hub.rootConversation.waitForIdle(CTX);
    eq([hasSkill(reqs[3]!, "desktop-automation"), allToolResults(await f.hub.rootConversation.context(CTX),
      "kulo_skill_read").at(-1)?.isError], [true, true]);
  });
});
