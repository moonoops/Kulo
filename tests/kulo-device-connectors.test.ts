import fs from "node:fs";
import vm from "node:vm";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { describe, expect, it, vi } from "vitest";
import { EnvManager } from "@kulo/env";
import {
  CONNECTORS_CAPABILITY, DEVICE_CONNECTORS_CAPABILITY, SPARK_VERIFIED_BINDING_CAPABILITY, isConnectorCallRequest,
  type ConnectorCallRequest, type ConnectorCallResult, type DeviceConnection, type RawConnectorEvent,
} from "@kulo/protocol";
import { fingerprint, type CliRunner } from "../packages/env/src/connectors/cli-runner.js";
import { discoverSpark } from "../packages/env/src/connectors/device-connectors.js";
import { discoverGitHub, invokeGitHub } from "../packages/env/src/connectors/github-cli.js";
import { discoverLark, invokeLark, validLarkArgs } from "../packages/env/src/connectors/lark-cli.js";
import { invokeNative, type NativeApplicationRunner } from "../packages/env/src/connectors/native-applications.js";
import { SparkMailConnector } from "../packages/env/src/connectors/spark-mail.js";
import { AssistantDoc } from "../packages/hub/src/assistant-state.js";
import { AssistantLedger } from "../packages/hub/src/assistant-ledger.js";
import { LarkConnectorService, type LarkPersistedConfig } from "../packages/hub/src/connectors/lark-connector.js";
import { LarkDeviceRouter } from "../packages/hub/src/connectors/lark-devices.js";
import { SparkMailService } from "../packages/hub/src/connectors/spark-mail-service.js";
import { larkReplyBinding } from "../packages/hub/src/tools-assistant.js";
import { makeConnectorEvent, makeEnvDescriptor } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { connectWsClient, createEnvWsHost, startEnvAgent } from "./helpers/net-ws-harness.js";
import { startHttpWsPair } from "./helpers/push-harness.js";
import { makeExecutable, registerCleanup, stubEnv, useTempDir } from "./helpers/temp-env.js";

const out = (data: unknown) => ({ ok: true, stdout: JSON.stringify(data), stderr: "" });
const pass = (s: string) => s;
const auth = (id: string) => ({ appId: "cli_app", identities: { user: {
  openId: id, userName: "Account", available: true, scope: "search:message", tokenStatus: "valid", access_token: "NEVER_FORWARD",
} } });
const connection = (id: string, deviceId: string, account = "ou_user"): DeviceConnection => ({
  id, driverId: "lark-cli", profile: "work", deviceId, revision: 1, accountFingerprint: fingerprint(["cli_app", account]),
});

describe("device connector execution", () => {
  it("discovers only identities, pins the GitHub host, and never returns stale account data", async () => {
    let loggedInAs = 17, after = 17;
    const run = vi.fn<CliRunner>(async (args) => {
      if (args.includes("user")) return out({ id: loggedInAs, login: "example", token: "NEVER_FORWARD" });
      loggedInAs = after;
      return out({ number: 5, title: "issue", body: "private", comments: 0 });
    });
    const candidate = await discoverGitHub(run);
    expect(run.mock.calls).toHaveLength(1);
    expect(run.mock.calls[0]?.[0]).toEqual(["api", "--hostname", "github.com", "--method", "GET", "user", "--jq", "{id,login}"]);
    expect(JSON.stringify(candidate)).not.toContain("NEVER_FORWARD");
    const req = { driverId: "gh", action: "read_issue", params: { owner: "acme", repo: "app", issue_number: 5 }, accountFingerprint: candidate.accountFingerprint! } as const;
    for (const extra of [{ repo: ".." }, { hostname: "evil.invalid" }, { owner: "--help" }, { method: "POST" }, { repo: "other?q" }]) {
      expect(await invokeGitHub(run, { ...req, params: { ...req.params, ...extra } })).toMatchObject({ ok: false, code: "invalid_request" });
    }
    expect(run).toHaveBeenCalledTimes(1);
    expect(await invokeGitHub(run, req)).toMatchObject({ ok: true, data: { number: 5, title: "issue" } });
    expect(run.mock.calls[2]?.[0].slice(0, 6)).toEqual(["api", "--hostname", "github.com", "--method", "GET", "repos/acme/app/issues/5"]);
    after = 12;
    const stale = await invokeGitHub(run, req);
    expect(stale).toMatchObject({ ok: false, code: "account_changed" });
    expect(stale.data).toBeUndefined();
    const mark = run.mock.calls.length;
    expect((await invokeGitHub(run, req)).ok).toBe(false);
    expect(run.mock.calls.slice(mark).every(([args]) => args.includes("user"))).toBe(true);
  });

  it("keeps Lark discovery out of IM, drops auth secrets and accepts only supported operations", async () => {
    const run = vi.fn<CliRunner>(async (args) => args[0] === "profile" ? out([{ name: "work" }, { name: "--help" }]) : out(auth("ou_user")));
    const candidates = await discoverLark(run);
    expect(candidates).toMatchObject([{ ready: true, profile: "work", accountFingerprint: connection("x", "mac").accountFingerprint }]);
    expect(run.mock.calls.map(([args]) => args)).toEqual([["profile", "list"], ["--profile", "work", "auth", "status", "--json"]]);
    const req = { driverId: "lark-cli", action: "invoke", profile: "work", timeoutMs: 5_000,
      accountFingerprint: candidates[0]!.accountFingerprint!, args: ["auth", "status", "--json"] } as const;
    expect(JSON.stringify(await invokeLark(run, { ...req, args: [...req.args] }))).not.toContain("NEVER_FORWARD");
    const mark = run.mock.calls.length;
    const read = ["im", "+chat-messages-list", "--as", "user", "--chat-id", "oc_room", "--order", "desc", "--page-size", "10", "--no-reactions", "--format", "json"];
    const write = ["docs", "+update", "--as", "user", "--doc", "DocA", "--doc-format", "xml", "--command", "append", "--revision-id", "3", "--content"];
    expect(validLarkArgs([...write, "<p>hello &amp; thanks</p>"])).toBe(true);
    expect(validLarkArgs(read)).toBe(true);
    for (const args of [["api", "GET"], ["--profile", "other", ...read], [...read, "--output", "path"],
      read.map((s) => s === "user" ? "bot" : s), [...write, "<p><file src='x'/></p>"], ["auth", "login", "--json"]]) {
      expect((await invokeLark(run, { ...req, args })).ok).toBe(false);
    }
    expect(run.mock.calls).toHaveLength(mark);
    expect(isConnectorCallRequest({ driverId: "device", action: "discover", command: "other" })).toBe(false);
    expect(isConnectorCallRequest({ ...req, driverId: "lark-cli", profile: "../work" })).toBe(false);
  });

  it("passes file-looking Lark replies and XML drafts literally via stdin", async () => {
    const run = vi.fn<CliRunner>(async (args) => args.includes("auth") ? out(auth("ou_user")) : out({ ok: true, data: {} }));
    const req = { driverId: "lark-cli", action: "invoke", profile: "work", timeoutMs: 5_000,
      accountFingerprint: fingerprint(["cli_app", "ou_user"]) } as const;
    for (const [args, text] of [
      [["im", "+messages-send", "--as", "user", "--chat-id", "oc_demo", "--text", "@notes.txt", "--format", "json"], "@notes.txt"],
      [["docs", "+update", "--as", "user", "--doc", "DocA", "--doc-format", "xml", "--command", "append", "--revision-id", "2", "--content", "<p>literal</p>"], "<p>literal</p>"],
    ] as [string[], string][]) {
      expect((await invokeLark(run, { ...req, args })).ok).toBe(true);
      const [actual, , input] = run.mock.calls.at(-2)!;
      expect(actual).not.toContain(text);
      expect(actual).toContain("-");
      expect(input).toBe(text);
    }
  });

  it("binds native permission prompts to an explicit probe and rejects malformed operations and account changes before sending", async () => {
    const run = vi.fn<NativeApplicationRunner>(async (r) => r.action === "probe"
      ? { authorized: true, accountReady: true, username: "one", readable: true } : { accepted: true });
    const invoke = (q: Parameters<typeof invokeNative>[1]) => invokeNative("", q, undefined, run);
    expect(await invoke({ driverId: "mail", action: "probe", requestPermission: true })).toEqual({ ok: true, data: { username: "one" } });
    const q = { driverId: "mail", action: "execute", expectedUsername: "one", operation: { kind: "app", action: "mail.send",
      params: { to: ["owner@example.org"], subject: "hello", body: "body" } } } as const;
    expect((await invoke({ ...q, operation: { ...q.operation, params: { ...q.operation.params, databasePath: "/other" } } })).ok).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect((await invoke({ ...q, expectedUsername: "two" })).code).toBe("account_changed");
    expect((await invoke(q)).ok).toBe(true);
    expect(run.mock.calls.map(([r]) => [r.action, r.requestPermission])).toEqual([["probe", true], ["probe", false], ["probe", false], ["mail.send", false]]);
  });

  it("rejects stale Spark reads and draft confirmations without consulting an alternate desktop", async () => {
    let account = "work@example.org", changed = false;
    const calls: string[] = [];
    const sparkConnector = new SparkMailConnector({ runner: async (_exe, args) => {
      calls.push(args[0]!);
      if (args[0] === "accounts") return out({ accounts: [{ email: account, access: "triage" }] });
      if (changed) account = "other@example.org";
      return out({ emails: ["private"] });
    } });
    const [candidate] = await discoverSpark({ sparkConnector });
    const bindings: DeviceConnection[] = [{ ...connection("connection-s", "mac"), driverId: "spark-mail", accountFingerprint: candidate!.accountFingerprint! }];
    const envs = ["mac", "pc"].map(id => makeEnvDescriptor({ id, kind: "reverse-ws", platform: "darwin", capabilities: [DEVICE_CONNECTORS_CAPABILITY, SPARK_VERIFIED_BINDING_CAPABILITY] }));
    let session: string | undefined = "first";
    const service = new SparkMailService({ listOnlineEnvs: () => envs, connections: () => bindings, sessionFor: () => session,
      callConnector: async (id, request) => { expect(id).toBe("mac"); return sparkConnector.invoke(request); }, isEnabled: async () => true, redact: pass });
    expect((await service.invokeRead("list_emails", {}, "pc")).ok).toBe(false);
    expect((await service.invokeRead("list_emails")).ok).toBe(true);
    const snap = await service.status();
    expect(snap.accountFingerprint).toBe(candidate!.accountFingerprint);
    session = undefined;
    expect((await service.status()).available).toBe(false);
    session = "renewed";
    expect((await service.status()).available).toBe(true);
    const binding = { envId: snap.envId, accountId: snap.accountId, sourceVersion: snap.accountFingerprint,
      connectionId: snap.connectionId, connectionRevision: snap.connectionRevision };
    bindings[0]!.revision++;
    expect(await service.executeConfirmedDraft({ body: "draft" }, "mac", binding)).toMatchObject({ ok: false, preDispatch: true });
    expect(calls).not.toContain("draft");
    changed = true;
    expect((await service.invokeRead("list_emails")).data).toBeUndefined();
    expect((await service.invokeRead("list_emails")).ok).toBe(false);
    expect(calls.filter((v) => v === "emails")).toHaveLength(2);
    bindings.push({ ...bindings[0]!, id: "connection-b", deviceId: "pc" });
    expect((await service.status()).available).toBe(false);
    envs[0]!.online = false;
    expect((await service.invokeRead("list_emails", {}, "mac")).ok).toBe(false);
  });
});

describe("paired devices", () => {
  it.skipIf(process.platform !== "darwin")("reports the latest local device ID after joining a cluster", async () => {
    const root = useTempDir("kulo-device-rename-");
    const manager = new EnvManager({ enableLocal: true, localRootDir: root, localNotificationsDbPath: root + "/missing-fixture-db" });
    await manager.start();
    registerCleanup(() => manager.close());
    manager.setLocalEnvId("joined-mac");
    expect(manager.getConnectorStatuses()).toMatchObject([{ envId: "joined-mac", enabled: false }]);
    manager.setConnectorConfig({ driverId: "macos-notifications", enabled: true, mutedApps: [], deviceIds: ["local"] });
    expect(manager.getConnectorStatuses()).toMatchObject([{ envId: "joined-mac", enabled: false }]);
  });

  it("routes calls and notification grants only to the selected socket, including after reconnect", async () => {
    const manager = new EnvManager({ enableLocal: false, envTokens: { mac: "fixture-mac", pc: "fixture-pc", old: "fixture-old" } });
    await manager.start();
    registerCleanup(() => manager.close());
    const onEvents = vi.fn();
    manager.setConnectorHandlers({ onEvents });
    const { url } = await startHttpWsPair(() => {}, (ws) => manager.handleEnvWebSocket(ws));
    manager.setConnectorConfig({ driverId: "macos-notifications", enabled: true, deviceIds: ["mac"], deviceEpochs: { mac: "connection-mac" }, mutedApps: ["hidden"] });
    const connect = async (envId: string) => {
      const client = await connectWsClient(url);
      client.send({ type: "env.register", envId, name: "Shared name", rootDir: "/tmp", token: "fixture-" + envId, platform: "darwin", arch: "arm64",
        capabilities: envId === "old" ? [CONNECTORS_CAPABILITY] : [CONNECTORS_CAPABILITY, DEVICE_CONNECTORS_CAPABILITY] });
      const msg = await client.waitForJson((m) => m.type === "hub.connector_config", 3000);
      expect(msg.config).toEqual(envId === "mac" ? { driverId: "macos-notifications", enabled: true, sourceId: "connection-mac", mutedApps: ["hidden"] }
        : { driverId: "macos-notifications", enabled: false, mutedApps: [] });
      return client;
    };
    const mac = await connect("mac"), pc = await connect("pc");
    await connect("old");
    const discovery = { driverId: "device", action: "discover" } as const;
    expect((await manager.callConnector("old", discovery)).code).toBe("connectors_unsupported");
    const pending = manager.callConnector("mac", discovery);
    const req = await mac.waitForJson((m) => m.type === "hub.connector_call", 3000);
    pc.send({ type: "env.connector_call_result", requestId: req.requestId, result: { ok: true, data: ["forged"] } });
    const event = (client: typeof mac, streamId: string, sourceEpoch: string, batchId: string) => {
      client.send({ type: "env.connector_events", batch: { batchId, driverId: "macos-notifications", streamId, sourceEpoch, cursorAfter: "1", events: [makeConnectorEvent()] } });
      return client.waitForJson((m) => m.type === "hub.connector_ack" && (m.ack as { batchId: string }).batchId === batchId, 3000);
    };
    expect((await event(pc, "macos-notifications:mac", "connection-mac:1", "pc-fake")).ack).toMatchObject({ status: "rejected" });
    expect((await event(mac, "macos-notifications:mac", "connection-old:1", "old-source")).ack).toMatchObject({ status: "rejected" });
    expect(onEvents).not.toHaveBeenCalled();
    mac.send({ type: "env.connector_call_result", requestId: req.requestId, result: { ok: true, data: [] } });
    expect(await pending).toEqual({ ok: true, data: [] });
    expect(pc.messages.some((m) => m.type === "hub.connector_call")).toBe(false);
    const beforeCancel = mac.mark(), ctrl = new AbortController();
    const abandoned = manager.callConnector("mac", discovery, 5_000, ctrl.signal);
    const active = await mac.waitForJson((m) => m.type === "hub.connector_call", { after: beforeCancel });
    ctrl.abort();
    expect(await abandoned).toMatchObject({ ok: false, code: "cancelled" });
    expect((await mac.waitForJson((m) => m.type === "hub.connector_cancel", { after: beforeCancel })).requestId).toBe(active.requestId);
    await mac.close();
    const next = await connect("mac");
    const after = next.mark();
    manager.setConnectorConfig({ driverId: "macos-notifications", enabled: true, deviceIds: ["pc"], deviceEpochs: { pc: "connection-pc" }, mutedApps: [] });
    expect((await next.waitForJson((m) => m.type === "hub.connector_config", { after, timeoutMs: 3000 })).config).toMatchObject({ enabled: false });
    expect((await event(next, "macos-notifications:mac", "connection-mac:1", "revoked-source")).ack).toMatchObject({ status: "rejected" });
    expect(onEvents).not.toHaveBeenCalled();
  });
});

function routerFixture(sessionFor?: (id: string) => string | undefined) {
  const ledger = new AssistantLedger({ stateDir: useTempDir("kulo-lark-devices-") });
  registerCleanup(() => ledger.close());
  const bindings: DeviceConnection[] = [connection("connection-pc", "pc", "ou_work"), connection("connection-mac", "mac", "ou_personal")];
  const config: LarkPersistedConfig = { enabled: true, selectedProfiles: [bindings[0]!.id] };
  const accounts: Record<string, string> = { pc: "ou_work", mac: "ou_personal" };
  const business: { id: string; cmd: string; args: string[] }[] = [];
  const cursorStore = ledger.larkCursorStore();
  const run = (id: string): CliRunner => async args => {
    if (args[0] === "profile") return out([{ name: "work" }]);
    expect(args.slice(0, 2)).toEqual(["--profile", "work"]);
    if (args[2] === "auth") return out(auth(accounts[id]!));
    const cmd = args[3]!;
    business.push({ id, cmd, args });
    const data = cmd === "+agenda" ? { items: [] } : cmd === "+chat-list" ? { items: [{ chat_id: "oc_room", name: "Room" }] }
      : cmd === "+messages-send" ? { message_id: "om_sent" }
      : { messages: [{ message_id: "om_same", chat_id: "oc_room", create_time: 1_808_200_000, sender: { id: "ou_author" }, content: "private" }] };
    return out({ ok: true, data, identity: "user" });
  };
  const invoke = vi.fn(async (id: string, request: ConnectorCallRequest): Promise<ConnectorCallResult> => {
    if (request.driverId === "device") return { ok: true, data: await discoverLark(run(id)) };
    if (request.driverId !== "lark-cli") throw Error("unexpected driver");
    return invokeLark(run(id), request);
  });
  const register = vi.fn(async (r: Omit<DeviceConnection, "id" | "revision">) => {
    const value = { ...r, id: "connection-migrated", revision: 1 };
    bindings.push(value);
    return value;
  });
  const ingest = async (envId: string, streamId: string, events: RawConnectorEvent[], sourceEpoch = "v1") => {
    const result = await ledger.ingestBatch(envId, { batchId: "batch", driverId: "lark-cli", streamId, sourceEpoch, cursorAfter: "1", events }, pass);
    return { inserted: result.inserted.length, deduplicated: result.deduplicatedCount };
  };
  const devices = new LarkDeviceRouter({ list: () => bindings, invoke, register, sessionFor, config: async () => config,
    localDeviceId: () => "pc", name: (id) => id, ingest });
  const service = new LarkConnectorService({ devices, runner: devices.runner, cursorStore, persistedConfig: async () => config,
    saveConfig: async (next) => { Object.assign(config, next); }, redact: pass, onEvents: (profile, events, epoch) => devices.ingest(profile, events, epoch) });
  registerCleanup(() => service.close());
  return { service, devices, accounts, config, bindings, ledger, business, register, invoke, ingest };
}

describe("bound Lark accounts", () => {
  it("discards in-flight replies and cached status after losing or replacing a device session", async () => {
    let session: string | undefined = "first";
    const f = routerFixture((id) => id === "pc" ? session : undefined);
    const isLive = async () => (await f.service.status()).profiles.find(p => p.name === "connection-pc")?.ready;
    expect(await isLive()).toBe(true);
    const wait = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (id, request) => {
      const result = await wait(id, request);
      if (request.driverId === "lark-cli" && request.args.includes("+chat-messages-list")) session = "new";
      return result;
    });
    const stale = await f.service.readChat({ profile: "connection-pc", chatId: "oc_room" });
    expect(stale.ok).toBe(false);
    expect(JSON.stringify(stale)).not.toContain("private");
    session = undefined;
    expect(await isLive()).toBe(false);
    session = "restored";
    expect(await isLive()).toBe(true);
  });

  it("never crosses same-named profiles, retains device-bound cursors, and rejects stale reply cards", async () => {
    const { service, bindings, business, accounts, config, ledger } = routerFixture();
    const [pc, mac] = bindings as [DeviceConnection, DeviceConnection];
    expect((await service.syncNow()).ingestedCount).toBe(1);
    expect(await ledger.getLarkSyncCursor(pc.id + ":cli_app:ou_work", "im")).toBeTruthy();
    expect(await ledger.getLarkSyncCursor(mac.id + ":cli_app:ou_personal", "im")).toBeUndefined();
    expect((await service.readChat({ profile: mac.id, chatId: "oc_room" })).ok).toBe(false);
    expect((await service.readChat({ chatId: "oc_room" })).ok).toBe(true);
    const card = larkReplyBinding(await service.status({ force: true }));
    expect(card).toMatchObject({ profile: pc.id, accountId: "cli_app:ou_work", envId: "pc", sourceVersion: "1" });
    const confirm = () => service.executeConfirmedReply({ profile: pc.id, chatId: "oc_room", text: "reply",
      expectedBinding: { ...card!, chatId: "oc_room", expectedText: "reply" } });
    expect(await confirm()).toMatchObject({ ok: true, messageId: "om_sent" });
    expect(business.every((c) => c.id === "pc")).toBe(true);
    const recurring = await service.recurringAccount();
    pc.revision++;
    expect(await confirm()).toMatchObject({ ok: false, preDispatch: true });
    await expect(service.recurringAccess(recurring).inspect("DocA", async () => {})).rejects.toThrow();
    config.selectedProfiles.push(mac.id);
    expect(larkReplyBinding(await service.status({ force: true }))).toBeUndefined();
    expect((await service.readChat({ chatId: "oc_room" })).ok).toBe(false);
    expect((await service.syncNow()).ingestedCount).toBe(1);
    expect(await ledger.getLarkSyncCursor(mac.id + ":cli_app:ou_personal", "im")).toBeTruthy();
    const mark = business.length;
    accounts.pc = "ou_other";
    expect((await service.searchMessages({ profile: pc.id, query: "test" })).ok).toBe(false);
    expect(business).toHaveLength(mark);
    expect(business.filter((c) => c.cmd === "+messages-send")).toHaveLength(1);
  });

  it("deduplicates two devices only for the same verified identity and propagates recalls", async () => {
    const { ingest, ledger } = routerFixture();
    const stream = "lark-account:" + fingerprint(["cli_app", "ou_user"]);
    const event = makeConnectorEvent({ nativeEventId: "lark:im:om_same", appId: "lark:connection-mac", messageMeta: { messageId: "om_same" } });
    expect((await ingest("mac", stream, [event])).inserted).toBe(1);
    const [saved] = await ledger.listUndigestedEvents();
    const same = { ...event, appId: "lark:connection-pc" };
    expect((await ingest("pc", stream, [same], "v2")).deduplicated).toBe(1);
    expect((await ingest("pc", stream, [{ ...same, messageMeta: { deleted: true }, eventVersion: "deleted" }], "v2")).inserted).toBe(1);
    expect((await ledger.readEventsByIds([saved!.id], pass))[0]?.body).not.toBe(event.body);
    expect((await ingest("mac", stream, [{ ...event, eventVersion: "late" }])).deduplicated).toBe(1);
    expect((await ingest("pc", "lark-account:" + fingerprint(["cli_app", "ou_other"]), [same])).inserted).toBe(1);
  });

  it("migrates only a proven single local account, preserving its cursor exactly once", async () => {
    const f = routerFixture();
    f.bindings.length = 0;
    f.config.selectedProfiles = ["work"];
    await f.ledger.saveLarkSyncCursor({ accountKey: "cli_app:ou_work", channel: "im", completedUntilMs: 123, updatedAt: 456 });
    await f.service.start();
    expect(f.config).toEqual({ enabled: true, selectedProfiles: ["connection-migrated"] });
    expect(f.register).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "pc", profile: "work", allAgentsAvailable: false }));
    expect(await f.ledger.getLarkSyncCursor("connection-migrated:cli_app:ou_work", "im")).toMatchObject({ completedUntilMs: 123 });
    await f.service.start();
    expect(f.register).toHaveBeenCalledTimes(1);
    expect(f.business).toHaveLength(0);
  });

  it.each([[], ["work"], ["home", "work"]].map((profiles) => ({ profiles })))("pauses unverified legacy profiles $profiles without enrolling a new login", async ({ profiles }) => {
    const f = routerFixture();
    f.bindings.length = 0;
    f.config.selectedProfiles = profiles;
    await f.service.start();
    expect(f.config).toEqual({ enabled: false, selectedProfiles: profiles });
    expect(f.register).not.toHaveBeenCalled();
    expect(f.business).toHaveLength(0);
  });
});

describe("Hub and peer integration", () => {
  it("drops notifications from unbound, disconnected, spoofed, muted and previously bound sources", async () => {
    const { hub } = await createHubFixture({ enableLocalEnv: false });
    const cm = hub.connectionManager, sources = hub.deviceConnections, manager = hub.envManager;
    const descriptors = ["mac", "pc"].map((id) => makeEnvDescriptor({ id, platform: "darwin", capabilities: [DEVICE_CONNECTORS_CAPABILITY] }));
    const get = vi.spyOn(manager, "getEnvDescriptor").mockImplementation((id) => descriptors.find((d) => d.id === id));
    const enqueue = vi.spyOn(hub.assistantSorter, "enqueue").mockImplementation(() => {});
    const make = (envId: string, binding: string, appId = "org.example.mail") => ({
      driverId: "macos-notifications" as const, batchId: "batch-" + appId, streamId: "macos-notifications:" + envId,
      sourceEpoch: binding + ":1:2:3", cursorAfter: "1", events: [makeConnectorEvent({ appId })],
    });
    const enable = () => cm.registerDevice({ driverId: "macos-notifications", deviceId: "mac", profile: "default", accountFingerprint: fingerprint(["mac"]) });
    try {
      await hub.configureAssistantNotifications({ enabled: true, muteApp: "org.example.muted" });
      expect(sources.notificationConfig(true, []).deviceIds).toEqual([]);
      expect((await hub._ingestConnectorBatch("pc", make("pc", "unknown"))).status).toBe("rejected");
      const old = await enable();
      const oldBatch = make("mac", old.id);
      expect(sources.notificationConfig(true, [])).toMatchObject({ deviceIds: ["mac"], deviceEpochs: { mac: old.id } });
      expect(sources.acceptsNotification("mac", oldBatch)).toBe(true);
      for (const [id, batch] of [["pc", oldBatch], ["pc", make("pc", old.id)], ["mac", make("pc", old.id)],
        ["mac", make("mac", "old")], ["mac", make("mac", old.id, "lark:spoof")]] as const) {
        expect((await hub._ingestConnectorBatch(id, batch)).status).toBe("rejected");
      }
      descriptors[0]!.online = false;
      expect((await hub._ingestConnectorBatch("mac", oldBatch)).status).toBe("rejected");
      descriptors[0]!.online = true;
      expect((await hub._ingestConnectorBatch("mac", make("mac", old.id, "org.example.muted"))).status).toBe("accepted");
      expect(enqueue).not.toHaveBeenCalled();
      expect((await hub._ingestConnectorBatch("mac", oldBatch)).status).toBe("accepted");
      expect(enqueue).toHaveBeenCalledTimes(1);
      await cm.remove(old.id, old.revision);
      expect((await hub._ingestConnectorBatch("mac", oldBatch)).status).toBe("rejected");
      const fresh = await enable();
      expect(fresh.id).not.toBe(old.id);
      expect((await hub._ingestConnectorBatch("mac", oldBatch)).status).toBe("rejected");
      expect((await hub._ingestConnectorBatch("mac", make("mac", fresh.id))).status).toBe("accepted");
      expect(enqueue).toHaveBeenCalledTimes(2);
    } finally { enqueue.mockRestore(); get.mockRestore(); }
  });

  it.skipIf(process.platform === "win32")("runs identity-only discovery and a bound read through the real peer and a fixture CLI", async () => {
    const tools = useTempDir("connector-cli-fixture-"), rootDir = useTempDir("connector-env-fixture-");
    makeExecutable(tools, "gh", `#!/bin/sh
[ -z "$GH_TOKEN" ] && [ -z "$KULO_SECRET" ] || exit 3
case "$6" in
user) printf '%s' '{"id":31,"login":"fixture-gh"}' ;;
repos/acme/demo/issues/2) printf '%s' '{"number":2,"title":"fixture"}' ;;
*) exit 1 ;;
esac
`);
    stubEnv({ PATH: tools + ":" + process.env.PATH, GH_TOKEN: "fixture-override", KULO_SECRET: "fixture-secret" });
    const { manager, url } = await createEnvWsHost({ remote: "fixture-remote" });
    await startEnvAgent({ envId: "remote", hubUrl: url, rootDir, authToken: "fixture-remote", reconnect: false });
    const scanned = await manager.callConnector("remote", { driverId: "device", action: "discover", driverIds: ["gh"] });
    expect(scanned).toEqual({ ok: true, data: [{ driverId: "gh", ready: true, accountLabel: "fixture-gh", accountFingerprint: fingerprint(["github.com", "31"]) }] });
    const result = await manager.callConnector("remote", { driverId: "gh", action: "read_issue", accountFingerprint: fingerprint(["github.com", "31"]),
      params: { owner: "acme", repo: "demo", issue_number: 2 } });
    expect(result).toMatchObject({ ok: true, data: { number: 2, title: "fixture" } });
  });
});

describe("legacy Lark authorization boundaries", () => {
  it("does not restore wildcard history or enroll an unknown login through the compatibility settings endpoint", async () => {
    const f = routerFixture();
    const before = f.config.selectedProfiles[0];
    await f.service.configure({ enabled: true, selectedProfiles: [] });
    expect(f.config).toEqual({ enabled: false, selectedProfiles: [before] });
    await f.service.configure({ enabled: true, selectedProfiles: ["work"] });
    expect(f.config).toEqual({ enabled: false, selectedProfiles: [before] });
    expect(f.business).toHaveLength(0);
  });

  it("binds the original local device on first cluster join, without retargeting after standby promotion", async () => {
    const { hub } = await createHubFixture({ enableLocalEnv: true });
    const em = hub.envManager, cm = hub.connectionManager, cli = hub.larkConnector;
    const setLegacy = () => hub.harness.commit(async tx => { (await tx.doc(AssistantDoc)).lark = { enabled: true, selectedProfiles: ["work"] }; }, BG);
    const snap = async () => (await hub.harness.snapshot(AssistantDoc, BG))!.lark;
    const spy = vi.spyOn(em, "callConnector").mockImplementation(async (_id, req) => {
      if (req.driverId === "device") return { ok: true, data: [{ driverId: "lark-cli", profile: "work", ready: true,
        accountFingerprint: fingerprint(["cli_app", "ou_user"]), accountLabel: "Profile" }] };
      if (req.driverId === "lark-cli" && req.args[0] === "auth") return { ok: true, data: out(auth("ou_user")) };
      throw Error("unexpected business read");
    });
    try {
      await setLegacy();
      await hub.assistantLedger.saveLarkSyncCursor({ accountKey: "cli_app:ou_user", channel: "im", completedUntilMs: 123, updatedAt: 456 });
      expect(em.localEnvId).toBe("local");
      await cli.start();
      const [record] = cm.listDeviceConnections().filter((r) => r.driverId === "lark-cli");
      expect(record?.deviceId).toBe("local");
      expect(await snap()).toEqual({ enabled: true, selectedProfiles: [record!.id] });
      em.setLocalEnvId("original");
      hub.setClusterHostContext({ localNodeId: "original", legacyLocalNodeId: "original" });
      expect(cm.listDeviceConnections().find((r) => r.id === record!.id)?.deviceId).toBe("original");
      await cli.status({ force: true });
      expect(spy.mock.calls.at(-1)?.[0]).toBe("original");
      em.setLocalEnvId("standby");
      hub.setClusterHostContext({ localNodeId: "standby", legacyLocalNodeId: "original" });
      const current = cm.listDeviceConnections().find((r) => r.id === record!.id);
      expect(current?.deviceId).toBe("original");
      await cli.status({ force: true });
      expect(spy.mock.calls.some(([id]) => id === "standby")).toBe(false);
      await cm.remove(record!.id, record!.revision);
      await setLegacy();
      spy.mockClear();
      await cli.start();
      expect(await snap()).toEqual({ enabled: false, selectedProfiles: ["work"] });
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
});

describe("embedded macOS app identity checks", () => {
  const source = fs.readFileSync(new URL("../packages/hub/native/kulo-native-applications.js", import.meta.url), "utf8");
  const call = (appId: "messages" | "mail", app: unknown, action: string, params?: unknown, expectedUsername?: string) => JSON.parse(vm.runInNewContext(source + "\nkulo(input);", {
    input: JSON.stringify({ appId, action, params, expectedUsername }), Application: () => app,
  }));
  it("never chooses the first of multiple Messages identities or a chat owned by another account", () => {
    const account = (id: string) => ({ enabled: () => true, connectionStatus: () => "connected", serviceType: () => "iMessage", id: () => id });
    const a = account("one"), b = account("two");
    let target = b;
    const app = { accounts: [a, b], send: vi.fn(), chats: { whose: () => [{ account: () => target }] } };
    const send = (username: string) => call("messages", app, "messages.send", { chatId: "chat", text: "answer" }, username);
    expect(call("messages", app, "probe").username).toBeUndefined();
    expect(send("one").kuloError).toBe("connection_app_account_unavailable");
    app.accounts = [a];
    expect(send("two").kuloError).toBe("connection_app_account_unavailable");
    expect(send("one").kuloError).toBe("connection_app_target_unavailable");
    expect(app.send).not.toHaveBeenCalled();
    target = a;
    expect(send("one").accepted).toBe(true);
    expect(app.send).toHaveBeenCalledTimes(1);
  });

  it("uses only a uniquely matched Mail default and checks it again inside the sending process", () => {
    const personal = "home@example.org", work = "work@example.org";
    const account = (address: string) => ({ enabled: () => true, emailAddresses: () => [address] });
    let primary = "";
    const draft = { sender: "", id: () => 1, toRecipients: [] as string[], save: vi.fn() };
    const app = { accounts: [account(personal), account(work)], inbox: () => ({ messages: [] }), primaryEmail: () => primary,
      outgoingMessages: [] as unknown[], OutgoingMessage: vi.fn(() => draft), send: vi.fn(() => true), ToRecipient: (r: string) => r };
    const send = (sender?: string, expected = work) => call("mail", app, "mail.send", { sender, to: ["to@example.org"], cc: [], bcc: [] }, expected);
    expect(call("mail", app, "probe").username).toBeUndefined();
    expect(send().kuloError).toBe("connection_app_account_unavailable");
    primary = work;
    expect(call("mail", app, "probe").username).toBe(work);
    expect(send(personal).kuloError).toBe("connection_app_account_unavailable");
    primary = personal;
    expect(send(work).kuloError).toBe("connection_app_account_unavailable");
    primary = work;
    app.accounts.push(account(work));
    expect(send().kuloError).toBe("connection_app_account_unavailable");
    expect(app.OutgoingMessage).not.toHaveBeenCalled();
    app.accounts.pop();
    expect(send().accepted).toBe(true);
    expect(draft.sender).toBe(work);
    expect(app.send).toHaveBeenCalledTimes(1);
  });
});
