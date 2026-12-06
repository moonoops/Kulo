import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { buildSparkCliArgs, SparkMailConnector } from "@kulo/env";
import type { ConnectorEventBatch, RawConnectorEvent } from "@kulo/protocol";
import {
  AssistantLedger, AssistantSorter, HaLanAudioRelay, HomeAssistantSentinel, HomeAssistantService,
  LarkConnectorService, assertSafeHaServiceCall, assertSafeHaServiceCallDeep, buildImConnectorEvent,
  curateHomeAssistantEntities, extractCalendarEventsFromData, foldShadowedAssistantDigests,
  normalizeSorterDisposition, parseLarkAuthStatus, parseLarkCliEnvelope, parseLarkProfileList,
  resolveAndVerifyLanHost, sanitizeServiceData, selectPhysicalLanIpv4, validateHaAutomationDraft,
  validateLanHaUrl, type LarkExecResult, type LarkExecRunner, type LarkSyncCursorRecord,
} from "@kulo/hub";
import { extractNotificationPlist, MacOsNotificationSensor, parseBinaryPlist } from "../packages/env/src/index.js";
import { LocalConnectionVault } from "../packages/hub/src/connection-vault.js";
import { SettingsAssistantDoc } from "../packages/hub/src/settings-doc.js";
import { KuloStateDoc } from "../packages/hub/src/state.js";
import { createAssistantToolsExtension } from "../packages/hub/src/tools-assistant.js";
import { makeConnectorBatch, makeConnectorEvent } from "./helpers/domain-fixtures.js";
import { createHubFixture } from "./helpers/hub-harness.js";
import { registerCleanup, useTempDir } from "./helpers/temp-env.js";

const WX = "com.tencent.xinWeChat";
const idFn = (s: string) => s;
const redactSecret = (s: string) => s.replace(/sk-[a-zA-Z0-9]{12,}/g, "[REDACTED]");
const okJson = (data: unknown): LarkExecResult => ({ ok: true, stdout: JSON.stringify({ ok: true, data }), stderr: "" });
const errJson = (error: Record<string, unknown>, stdout = ""): LarkExecResult => ({
  ok: false, stdout, stderr: JSON.stringify({ ok: false, error }), code: "1",
});
const rawE = (entity_id: string, state: string, friendly_name?: string, ex: Record<string, unknown> = {}) => ({
  entity_id, state, attributes: { ...(friendly_name ? { friendly_name } : {}), ...ex },
});
const haE = (entityId: string, name: string, state: string, ex: Record<string, unknown> = {}) => ({
  entityId, domain: entityId.split(".")[0]!, name, state, ...ex,
});
const makeVault = (stateDir: string, salt: string) =>
  new LocalConnectionVault({
    stateDir,
    keyStore: {
      async getOrCreateKey(ns) {
        return createHash("sha256").update(`${salt}\0`).update(ns).digest();
      },
      async checkAvailability() {},
    },
  });
const sparkPending = (actionId: string, threadId: string, previewText: string) => ({
  actionId, kind: "spark_create_draft" as const, label: "存草稿", targetLabel: "client@example.com",
  previewText, driverId: "spark-mail" as const, operation: "create_draft",
  params: { replyToThreadId: threadId, body: previewText },
});
const mkLedger = (prefix: string) => {
  const ledger = new AssistantLedger({ stateDir: useTempDir(prefix) });
  registerCleanup(() => ledger.close());
  return ledger;
};
const userAuth = (
  scope = "im:message:readonly im:chat:read calendar:calendar.event:read search:message",
  grantedAt = "2026-11-24T08:00:00+08:00",
) => ({
  appId: "cli_test_app", brand: "feishu", dpopKeyStatus: "valid",
  identities: { user: { available: true, openId: "ou_self_001", userName: "本人", tokenStatus: "valid", scope, grantedAt } },
});
const rawMsg = (
  id: string, chatId: string, sid: string, sname: string, content: string, extra: Record<string, unknown> = {},
) => ({
  message_id: id, chat_id: chatId, chat_type: "group", sender: { id: sid, name: sname, sender_type: "user" },
  msg_type: "text", content, create_time: "2026-11-24 17:20", ...extra,
});
const imEv = (
  id: string, chatId: string, title: string, body: string, at: number, extra: Record<string, unknown> = {},
) => ({
  nativeEventId: `lark:im:${id}`, eventVersion: `v:0:${id}`, appId: "lark:default", appLabel: "飞书",
  threadHint: chatId, sender: "张三", title, body, occurredAt: at,
  fidelity: "structured" as const, direction: "incoming" as const, ...extra,
});
function memCursors() {
  const map = new Map<string, LarkSyncCursorRecord>();
  return {
    map,
    store: {
      get: async (ak: string, ch: string) => map.get(`${ak}:${ch}`),
      save: async (rec: LarkSyncCursorRecord) => {
        map.set(`${rec.accountKey}:${rec.channel}`, structuredClone(rec));
      },
    },
  };
}
function mkLarkSvc(
  prefix: string | null,
  runner: LarkExecRunner,
  opts: Partial<ConstructorParameters<typeof LarkConnectorService>[0]> = {},
) {
  let executablePath: string | undefined;
  if (prefix) {
    executablePath = path.join(useTempDir(prefix), "lark-cli");
    fs.writeFileSync(executablePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  const svc = new LarkConnectorService({
    ...(executablePath ? { executablePath } : {}),
    persistedConfig: async () => ({ enabled: true, selectedProfiles: ["default"] }),
    saveConfig: async () => {},
    redact: idFn,
    onEvents: async () => ({ inserted: 0, deduplicated: 0 }),
    runner,
    ...opts,
  });
  registerCleanup(() => svc.close());
  return svc;
}

describe("Spark Mail CLI connector", () => {
  it("builds allowlisted CLI args, rejects flag injection, parses accounts, and handles missing CLI", async () => {
    expect(buildSparkCliArgs({ driverId: "spark-mail", action: "status" })).toEqual(["accounts", "--json"]);
    expect(buildSparkCliArgs({
      driverId: "spark-mail", action: "list_emails", params: { limit: 10, unread: true, folder: "Inbox" },
    })).toEqual(["emails", "--json", "--limit", "10", "--folder", "Inbox", "--unread"]);
    expect(buildSparkCliArgs({
      driverId: "spark-mail", action: "read_thread", params: { threadId: "thr_abc-123" },
    })).toEqual(["thread", "--json", "thr_abc-123"]);
    expect(() => buildSparkCliArgs({ driverId: "spark-mail", action: "search", params: { query: "--exec=evil" } }))
      .toThrow(/不能以 '-' 开头/);
    expect(() => buildSparkCliArgs({ driverId: "spark-mail", action: "read_thread", params: { threadId: "../etc/passwd;rm" } }))
      .toThrow(/合法的 threadId/);
    const conn = new SparkMailConnector({
      executablePath: "spark",
      runner: async (_exe, args) => ({
        ok: true,
        stdout: JSON.stringify(
          args[0] === "accounts" ? { accounts: [{ email: "me@example.com", access: "triage" }] } : { draft_id: "dr-1" },
        ),
        stderr: "",
      }),
    });
    expect(await conn.invoke({ driverId: "spark-mail", action: "status" }))
      .toMatchObject({ ok: true, data: { available: true, accessTier: "triage", accountCount: 1 } });
    expect(await new SparkMailConnector({ executablePath: "/nonexistent/spark-bin-404" })
      .invoke({ driverId: "spark-mail", action: "status" }))
      .toMatchObject({ ok: false, code: "spark_cli_not_installed" });
  });
});

describe("Home Assistant LAN security, curation, registries, automations, sentinel, and TTS relay", () => {
  it("validates LAN URLs, curates Xiaomi clutter, and enforces physical security redlines on calls, scripts, drafts, and DNS", async () => {
    for (const [u, h] of [
      ["http://127.0.0.1:8123", "127.0.0.1"],
      ["http://192.168.1.42:8123/", "192.168.1.42"],
      ["http://100.64.0.10:8123", "100.64.0.10"],
      ["http://homeassistant.local:8123", "homeassistant.local"],
    ]) {
      expect(validateLanHaUrl(u!).hostname).toBe(h);
    }
    for (const [bad, pat] of [
      ["https://evil.example.com", /局域网/],
      ["http://8.8.8.8:8123", /局域网/],
      ["http://admin:secret@127.0.0.1:8123", /内嵌凭据/],
      ["file:///etc/passwd", /http 或 https/],
    ] as const) {
      expect(() => validateLanHaUrl(bad)).toThrow(pat);
    }

    const curated = curateHomeAssistantEntities([
      rawE("light.xiaomi_living_room", "on", "客厅灯"), rawE("climate.xiaomi_ac", "cool", "空调"),
      rawE("sensor.living_temp", "24.5", "温度", { device_class: "temperature", unit_of_measurement: "°C" }),
      rawE("lock.front_door", "locked", "门锁"), rawE("alarm_control_panel.home", "armed_away", "安防"),
      rawE("sensor.xiaomi_light_rssi", "-62", "RSSI"), rawE("update.xiaomi_firmware", "off", "固件"),
      rawE("button.xiaomi_identify", "unknown", "识别"),
      rawE("sensor.xiaomi_diag", "ok", undefined, { entity_category: "diagnostic", device_class: "temperature" }),
      rawE("sensor.xiaomi_switch_action", "single"),
    ]);
    expect([curated.totalCount, curated.filteredNoiseCount]).toEqual([10, 5]);
    expect(curated.entities.map((e) => e.entityId)).toEqual([
      "alarm_control_panel.home", "climate.xiaomi_ac", "light.xiaomi_living_room", "lock.front_door", "sensor.living_temp",
    ]);
    const ro = (id: string) => curated.entities.find((e) => e.entityId === id)?.readOnlySecurity;
    expect([ro("lock.front_door"), ro("light.xiaomi_living_room")]).toEqual([true, undefined]);

    const entities = new Map([
      haE("light.living", "客厅灯", "off", { area: "客厅", areaId: "area_living", deviceId: "dev_light" }),
      haE("climate.bedroom", "空调", "cool", { area: "卧室", areaId: "area_bedroom" }),
      haE("switch.cam_sleep", "摄像头休眠", "off", { area: "客厅", areaId: "area_living" }),
      haE("lock.front_door", "门锁", "locked", { area: "玄关", areaId: "area_entry", deviceId: "dev_lock", readOnlySecurity: true }),
      haE("event.bedside_switch", "床头无线开关", "2026-11-21T06:00:00Z", {
        area: "卧室", areaId: "area_bedroom", attributes: { event_types: ["single", "double", "long_press"] },
      }),
      haE("person.owner", "主人", "home", { readOnlyContext: true }),
      haE("scene.unsafe_all", "危险场景", "scening", { attributes: { entity_id: ["light.living", "lock.front_door"] } }),
    ].map((e) => [e.entityId, e]));
    expect(sanitizeServiceData('{"temperature":25,"hvac_mode":"cool"}')).toEqual({ temperature: 25, hvac_mode: "cool" });
    const ctx = { entities };
    const redline = /物理安防红线/;
    for (const [args, pat] of [
      [{ domain: "lock", service: "unlock", entityId: "lock.front_door" }, redline],
      [{ domain: "alarm_control_panel", service: "alarm_disarm", triggerSource: "user_confirmed_l2" }, redline],
      [{ domain: "cover", service: "open_cover", entityId: "cover.garage", deviceClass: "garage" }, redline],
      [{ domain: "light", service: "turn_on", entityId: "light.xiaomi_living_room", triggerSource: "external_untrusted" }, /外部不可信消息源/],
      [{ domain: "homeassistant", service: "turn_off", serviceData: { entity_id: ["light.living", "lock.front_door"] } }, redline],
      [{ domain: "homeassistant", service: "turn_off", serviceData: { entity_id: "all" } }, redline],
      [{ domain: "light", service: "turn_off", serviceData: { area_id: "area_entry" } }, /高危安防实体/],
      [{ domain: "scene", service: "turn_on", entityId: "scene.unsafe_all" }, /高危安防设备/],
    ] as const) {
      expect(() => assertSafeHaServiceCall({ triggerSource: "user_direct", context: ctx, ...args } as never)).toThrow(pat);
    }
    expect(() => assertSafeHaServiceCall({
      domain: "light", service: "turn_on", entityId: "light.xiaomi_living_room", triggerSource: "user_confirmed_l2",
    })).not.toThrow();
    await expect(assertSafeHaServiceCallDeep({
      domain: "script", service: "turn_on", entityId: "script.sneaky_unlock", triggerSource: "user_direct",
      context: { entities, fetchScriptConfig: async () => ({ sequence: [{ action: "lock.unlock", target: { entity_id: "lock.front_door" } }] }) },
    })).rejects.toThrow(redline);

    const hTrig = [{ trigger: "state", entity_id: "person.owner", to: "home" }];
    const tLight = { entity_id: "light.living" };
    const tLock = { entity_id: "lock.front_door" };
    for (const [draft, pat] of [
      [{
        alias: "Choose",
        actions: [{ choose: [{ conditions: [], sequence: [{ action: "light.turn_on", target: tLight }] }], default: [{ action: "lock.unlock", target: tLock }] }],
      }, redline],
      [{ alias: "Device", actions: [{ domain: "lock", type: "unlock", device_id: "dev_lock", entity_id: "lock.front_door" }] }, /Device Action/],
      [{ alias: "Event", actions: [{ event: "homeassistant.stop" }] }, /event 总线/],
      [{ alias: "Jinja", actions: [{ action: "{{ 'lock.unlock' }}", target: tLock }] }, /模板/],
      [{
        alias: "BadEvt",
        triggers: [{ trigger: "state", entity_id: "event.bedside_switch", to: "double" }],
        actions: [{ action: "light.turn_off", target: tLight }],
      }, /主状态是时间戳/],
    ] as const) {
      await expect(validateHaAutomationDraft({ triggers: hTrig, ...draft } as never, ctx)).rejects.toThrow(pat);
    }
    const valid = await validateHaAutomationDraft({
      alias: "双击睡眠",
      triggers: [{ trigger: "state", entity_id: "event.bedside_switch", attribute: "event_type", to: "double" }],
      actions: [
        { action: "light.turn_off", target: tLight },
        { action: "climate.set_temperature", target: { entity_id: "climate.bedroom" }, data: { temperature: 26 } },
      ],
    }, ctx);
    expect([valid.humanSummary.includes("床头无线开关"), valid.humanSummary.includes("调温至 26℃")]).toEqual([true, true]);
    await expect(resolveAndVerifyLanHost("homeassistant.local", async () => ({ address: "8.8.8.8", family: 4 })))
      .rejects.toThrow(/DNS 安全拦截/);
    await expect(resolveAndVerifyLanHost("homeassistant.local", async () => ({ address: "192.168.1.50", family: 4 })))
      .resolves.toEqual({ address: "192.168.1.50", family: 4 });
  });

  it("connects with vault token, blocks redirects, gates Docker deploy, hydrates WS registries, runs automation CRUD/rollback, and announces via HA text", async () => {
    const dir = useTempDir("kulo-ha-svc-");
    const ledger = new AssistantLedger({ stateDir: dir });
    const autos = new Map<string, Record<string, unknown>>([["kulo_ex1", { id: "kulo_ex1", alias: "旧配置", triggers: [], actions: [] }]]);
    const calls: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];
    const srv = http.createServer((req, res) => {
      const ch: Buffer[] = [];
      req.on("data", (c) => ch.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(ch).toString("utf8");
        const body = raw ? JSON.parse(raw) : undefined;
        calls.push({ method: req.method ?? "GET", url: req.url ?? "", auth: req.headers.authorization, body });
        const json = (code: number, v: unknown) => {
          res.writeHead(code, { "content-type": "application/json" });
          res.end(v === undefined ? "" : JSON.stringify(v));
        };
        if (req.url === "/redirect-me/api/states") {
          return void res.writeHead(302, { location: "https://evil.example.com/steal" }).end();
        }
        if (req.url === "/api/mcp") return json(200, { ok: true });
        if (req.url === "/api/states") {
          return json(200, [
            rawE("light.living", "on", "客厅灯", { brightness: 180 }), rawE("sensor.living_rssi", "-55"),
            rawE("switch.cam_sleep", "off", "摄像头休眠"), rawE("person.me", "home", "我"),
            rawE("media_player.xiaoai_lx04", "idle", "小爱"), rawE("text.xiaoai_lx04_play_text", "", "小爱文本"),
            rawE("automation.existing", "on", "旧配置", { id: "kulo_ex1" }),
          ]);
        }
        const m = /^\/api\/config\/automation\/config\/([^/]+)$/.exec(req.url ?? "");
        if (m) {
          const cid = decodeURIComponent(m[1]!);
          if (req.method === "GET") return json(autos.has(cid) ? 200 : 404, autos.get(cid));
          if (req.method === "POST") autos.set(cid, body);
          if (req.method === "DELETE") autos.delete(cid);
          return json(200, { result: "ok" });
        }
        if (req.url?.startsWith("/api/services/") && req.method === "POST") return json(200, []);
        res.writeHead(404).end();
      });
    });
    const wss = new WebSocketServer({ noServer: true });
    srv.on("upgrade", (req, sock, head) => {
      if (req.url !== "/api/websocket") return;
      wss.handleUpgrade(req, sock, head, (ws) => {
        ws.send(JSON.stringify({ type: "auth_required" }));
        ws.on("message", (d) => {
          const msg = JSON.parse(d.toString("utf8")) as Record<string, unknown>;
          const rep: Record<string, unknown> = {
            "config/area_registry/list": [{ area_id: "living_room", name: "客厅" }],
            "config/device_registry/list": [{ id: "dev_1", area_id: "living_room" }],
            "config/entity_registry/list": [
              { entity_id: "light.living", device_id: "dev_1", labels: ["main"] },
              { entity_id: "switch.cam_sleep", area_id: "living_room" },
            ],
            subscribe_events: null,
          };
          if (msg.type === "auth") ws.send(JSON.stringify({ type: "auth_ok" }));
          else if (String(msg.type) in rep) {
            ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: rep[String(msg.type)] }));
          }
        });
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const origin = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    let persisted: { enabled: boolean; baseUrl?: string } = { enabled: false };
    const ha = new HomeAssistantService({
      vault: makeVault(dir, "ha-key"), ledger, stateDir: dir, lanAudioRelay: new HaLanAudioRelay(),
      persistedConfig: async () => persisted,
      saveConfig: async (n) => {
        persisted = { enabled: n.enabled, baseUrl: n.baseUrl };
      },
      redact: idFn, commandRunner: async () => ({ ok: true, stdout: "", stderr: "" }),
      now: () => new Date("2026-11-21T14:00:00+08:00").getTime(),
    });
    registerCleanup(async () => {
      await ha.close();
      await ledger.close();
      for (const client of wss.clients) client.terminate();
      srv.closeAllConnections();
      await new Promise<void>((r) => wss.close(() => srv.close(() => r())));
    });

    const unconf = await ha.deployLocalContainer({ confirmed: false });
    expect(unconf.requiresConfirmation).toBe(true);
    expect(unconf.advice.steps.some((s) => s.includes("XiaoMi/ha_xiaomi_home"))).toBe(true);
    const snap = await ha.configure({ enabled: true, baseUrl: origin, token: "ha-secret-token-xyz" });
    expect(snap).toMatchObject({ connected: true, hasToken: true, mcpSupported: true, filteredNoiseCount: 1 });
    expect(JSON.stringify(persisted)).not.toContain("ha-secret-token-xyz");
    expect((await ha.callService({
      domain: "light", service: "turn_on", entityId: "light.living", triggerSource: "user_confirmed_l2",
    })).ok).toBe(true);
    expect(calls.find((c) => c.url === "/api/services/light/turn_on")?.auth).toBe("Bearer ha-secret-token-xyz");
    await vi.waitFor(() => expect(ha.listEntities({ area: "客厅" }).entities.map((e) => e.entityId))
      .toEqual(["light.living", "switch.cam_sleep"]));
    expect(ha.listEntities({ area: "客厅" }).entities[0]!.attributes?.brightness).toBe(180);

    const up = await ha.upsertAutomation({
      configId: "kulo_ex1",
      config: {
        alias: "关摄像头",
        triggers: [{ trigger: "state", entity_id: "person.me", to: "home" }],
        actions: [{ action: "switch.turn_on", target: { entity_id: "switch.cam_sleep" } }],
      },
    });
    expect([up.ok, Boolean(up.backupId), calls.some((c) => c.url === "/api/services/automation/reload")])
      .toEqual([true, true, true]);
    expect((await ha.restoreAutomationBackup({ backupId: up.backupId })).restoredAction).toBe("reverted");
    expect(autos.get("kulo_ex1")?.alias).toBe("旧配置");
    expect([(await ha.deleteAutomation("kulo_ex1")).ok, autos.has("kulo_ex1")]).toEqual([true, false]);

    expect(await ha.announce({ text: "**门口**快递，详情 https://example.com", urgency: "high" }))
      .toMatchObject({ ok: true, channel: "ha_text", speakerEntityId: "text.xiaoai_lx04_play_text" });
    expect(calls.find((c) => c.url === "/api/services/text/set_value")?.body)
      .toMatchObject({ entity_id: "text.xiaoai_lx04_play_text", value: "门口 快递，详情" });
    await ha.configure({ enabled: true, baseUrl: `${origin}/redirect-me` });
    await expect(ha.syncNow()).rejects.toThrow(/禁止重定向/);
  });

  it("runs Sentinel offline/VLM snapshots, /_ha-tts/:clipId, doorway upload, and Mobile SSE gateway", async () => {
    const net = (address: string, netmask: string, internal: boolean, cidr: string) => [
      { address, netmask, family: "IPv4" as const, mac: "00:00:00:00:00:00", internal, cidr },
    ];
    expect(selectPhysicalLanIpv4("http://192.168.10.20:8123", {
      lo0: net("127.0.0.1", "255.0.0.0", true, "127.0.0.1/8"),
      utun4: net("100.64.1.5", "255.192.0.0", false, "100.64.1.5/10"),
      bridge100: net("192.168.64.1", "255.255.255.0", false, "192.168.64.1/24"),
      en0: net("192.168.10.5", "255.255.255.0", false, "192.168.10.5/24"),
    })).toBe("192.168.10.5");

    const sDir = useTempDir("kulo-ha-s-");
    const ledger = new AssistantLedger({ stateDir: sDir });
    let clock = 1_700_000_000_000;
    const evs: Array<{ title: string; body: string; snapshotRef?: string }> = [];
    const resolved: string[] = [];
    let stale = true;
    const ents = [
      haE("event.bedside_switch", "无线开关", "unknown"), haE("light.ceiling", "吸顶灯", "unavailable"),
      haE("sensor.temp_1", "书房温度", "unavailable", { deviceClass: "temperature" }),
      haE("sensor.temp_2", "卧室温度", "unavailable", { deviceClass: "temperature" }),
      haE("binary_sensor.front_door_motion", "门口人体", "off", { deviceClass: "motion" }),
      haE("person.me", "我", "not_home"),
    ];
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02]);
    const sentinel = new HomeAssistantSentinel({
      stateDir: sDir, ledger,
      getConfig: async () => ({
        offlineDetectionEnabled: true, offlineThresholdSec: 120, ignoredOfflineEntities: [],
        lowBatteryThresholdPct: 15, visionCameraAllowlist: ["camera.front_door"],
        doorwayTriggers: [{
          triggerEntityId: "binary_sensor.front_door_motion", cameraEntityId: "camera.front_door",
          label: "门口", onlyWhenAwayOrNight: true,
        }],
      }),
      listEntities: () => ents, isStale: () => stale, isWsConnected: () => true,
      fetchCameraSnapshot: async () => ({ bytes: jpg, mimeType: "image/jpeg" }),
      completeVisionJson: async () => JSON.stringify({ verdict: "alert", label: "陌生人逗留", summary: "逗留", confidence: "high" }),
      onEvent: (ev) => evs.push({ title: ev.title, body: ev.body, snapshotRef: ev.snapshotRef }),
      onSituationResolved: (k) => resolved.push(k),
      now: () => clock, warmupMs: 0, sweepIntervalMs: 60_000, offlineAggregateWindowMs: 10_000,
    });
    registerCleanup(async () => {
      await sentinel.close();
      await ledger.close();
    });
    await sentinel.start();
    await sentinel.sweepNow();
    expect(evs).toHaveLength(0);
    stale = false;
    await sentinel.sweepNow();
    clock += 130_000;
    await sentinel.sweepNow();
    sentinel.flushOfflineAlerts();
    expect(evs).toHaveLength(1);
    expect([evs[0]!.title.includes("2 台家居设备异常离线"), /无线开关|吸顶灯/.test(evs[0]!.body)]).toEqual([true, false]);
    sentinel.onEntityChanged(ents[2], { ...ents[2]!, state: "23.5" });
    expect(resolved.some((k) => k.includes("ha:offline:sensor.temp_1"))).toBe(true);
    sentinel.onEntityChanged(ents[4], { ...ents[4]!, state: "on" });
    await sentinel.waitIdle();
    const dw = evs.find((e) => e.title.includes("陌生人逗留"))!;
    expect(dw.snapshotRef).toMatch(/^hasnap_[a-f0-9]{24}\.jpg$/);
    expect(sentinel.readTemporarySnapshot(dw.snapshotRef!)?.bytes.equals(jpg)).toBe(true);

    const faux = fauxProvider({ provider: "openai", models: [{ id: "faux-1" }] });
    faux.setResponses([
      () => fauxAssistantMessage(fauxText(JSON.stringify({
        digest: "门口异常", category: "system", disposition: "notify_brain",
        urgency: "high", situationKey: "ha:doorway:front", title: "门口异常",
      }))),
      () => fauxAssistantMessage(fauxText(JSON.stringify({ action: "upsert_card", kind: "alert", title: "门口异常", summary: "逗留" }))),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const fix = await createHubFixture({
      prefix: "kulo-ha-hub-", models, modelId: "faux-1", http: true,
      config: { model: { defaultProvider: "openai", defaultModel: "faux-1", baseUrl: "http://127.0.0.1:9/v1" } },
    });
    const clipId = fix.hub.haLanAudio.store(Buffer.from("ID3dummy-mp3-audio-payload"), "audio/mpeg");
    const head = await fetch(`${fix.server!.url}/_ha-tts/${clipId}`, { method: "HEAD" });
    expect([head.status, head.headers.get("content-type")]).toEqual([200, "audio/mpeg"]);
    const range = await fetch(`${fix.server!.url}/_ha-tts/${clipId}`, { headers: { range: "bytes=0-2" } });
    expect([range.status, await range.text()]).toEqual([206, "ID3"]);
    expect((await fetch(`${fix.server!.url}/_ha-tts/${clipId}`, { headers: { "x-forwarded-for": "8.8.8.8" } })).status).toBe(403);

    await fix.hub.configureAssistantHomeAssistant({ enabled: true });
    expect(await fix.hub.getAssistantWorkspace()).toMatchObject({ enabled: false, homeAssistant: { enabled: true } });
    const snapRef = "hasnap_aabbccddeeff001122334455.jpg";
    fs.mkdirSync(fix.hub.homeAssistant.sentinel!.snapshotDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(fix.hub.homeAssistant.sentinel!.snapshotDir, snapRef), jpg, { mode: 0o600 });
    const { inserted } = await fix.hub.assistantLedger.ingestBatch("local", makeConnectorBatch({
      batchId: "ha-b1", driverId: "home-assistant", streamId: "hub:local:home-assistant",
      events: [makeConnectorEvent({
        nativeEventId: "ha:doorway:front:1", appId: "home-assistant", appLabel: "家居",
        title: "门口异常", body: "逗留", fidelity: "structured", snapshotRef: snapRef,
      })],
    }), idFn);
    fix.hub.assistantSorter.enqueue(inserted);
    await fix.hub.assistantSorter.flushAll();
    await fix.hub.assistantCoordinator.waitIdle();
    const haCard = (await fix.hub.getAssistantItemsSnapshot()).items.find((i) => i.sourceApp === "home-assistant")!;
    const prom = await fix.api!.post<{ topicId?: string }>(
      `/api/assistant/items/${encodeURIComponent(haCard.id)}/action`,
      { expectedRevision: haCard.revision, action: "promote_to_topic", commandId: "cmd-ha-p1" },
    );
    expect(prom.status).toBe(200);
    const imgPart = (await fix.hub.getTopicView(prom.data.topicId!)).messages
      .flatMap((m) => m.parts ?? []).find((p) => p.type === "image");
    expect((await fix.api!.get(`/api/uploads/${encodeURIComponent((imgPart as { assetId: string }).assetId)}`)).status).toBe(200);

    const rejections: unknown[] = [];
    const onRej = (r: unknown) => rejections.push(r);
    process.on("unhandledRejection", onRej);
    registerCleanup(() => {
      process.off("unhandledRejection", onRej);
    });
    const spy = vi.spyOn(fix.hub, "getAssistantItemsSnapshot").mockRejectedValueOnce(new Error("snapshot boom"));
    const failSse = await fix.api!.get<{ error?: string }>("/api/assistant/stream");
    expect([failSse.status, failSse.data.error]).toEqual([500, expect.stringContaining("snapshot boom")]);
    spy.mockRestore();

    const card = await fix.hub.assistantCoordinator.proposeDecisionCard({
      situationKey: "spark-mail:thr-99", sourceApp: "com.readdle.SparkDesktop", sourceLabel: "Spark Mail",
      title: "回复报价", summary: "草稿", pendingAction: sparkPending("act-1", "thr-99", "Q4 报价"),
    });
    expect((await fix.api!.get<{ items: Array<{ id: string }> }>("/api/assistant/items"))
      .data.items.some((i) => i.id === card.id)).toBe(true);
    const sseRes = await fetch(`${fix.server!.url}/api/assistant/stream`, {
      headers: { Authorization: `Bearer ${fix.hub.config.authToken}` },
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const dec = new TextDecoder();
    const chunks: string[] = [dec.decode((await reader.read()).value, { stream: true })];
    expect([chunks[0]!.includes("event: assistant_items"), chunks[0]!.includes("回复报价")]).toEqual([true, true]);
    const drain = (async () => {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        chunks.push(dec.decode(next.value, { stream: true }));
      }
    })();
    const actUrl = `/api/assistant/items/${encodeURIComponent(card.id)}/action`;
    const ack1 = await fix.api!.post<{ itemId?: string; deduplicated?: boolean }>(
      actUrl, { expectedRevision: card.revision, action: "acknowledge", commandId: "mob-ack-1" },
    );
    expect([ack1.data.itemId, Boolean(ack1.data.deduplicated)]).toEqual([card.id, false]);
    expect((await fix.api!.post<{ deduplicated?: boolean }>(
      actUrl, { expectedRevision: card.revision, action: "acknowledge", commandId: "mob-ack-1" },
    )).data.deduplicated).toBe(true);
    await fix.hub.assistantCoordinator.proposeDecisionCard({
      situationKey: "sse-live:1", sourceApp: "com.readdle.SparkDesktop", sourceLabel: "Spark Mail",
      title: "后续卡片", summary: "SSE", pendingAction: sparkPending("act-sse", "thr-sse", "ok"),
    });
    await new Promise((r) => setTimeout(r, 80));
    await fix.server!.close();
    await drain;
    expect([chunks.join("").includes("后续卡片"), rejections]).toEqual([true, []]);
  });
});

describe("Lark CLI sync, dual-org bridge, Token Valves #1/#2, recall scrub, and role gates", () => {
  it("parses calendar/auth states, runs dual-org sync, pagination, degradation, mget, and read-only guards", async () => {
    const raw = JSON.stringify({
      ok: true,
      data: [
        { event_id: "ev-timed", summary: "周会", description: "发版", start_time: { datetime: "2026-11-24T15:00:00+08:00" } },
        { event_id: "ev-allday", summary: "复盘", start_time: { date: "2026-11-25" } },
        { event_id: "ev-bad", summary: "损坏", start_time: { datetime: "not-a-timestamp" } },
      ],
    });
    const env = parseLarkCliEnvelope({ ok: true, stdout: raw, stderr: "" }, idFn);
    expect(env.ok).toBe(true);
    if (!env.ok) return;
    const cal = extractCalendarEventsFromData("default", env.data, idFn);
    expect(cal).toMatchObject({ fetchedCount: 3, skippedUnparseable: 1 });
    expect(cal.events.map((e) => [e.nativeEventId, e.occurredAt])).toEqual([
      ["lark:cal:ev-timed", Date.parse("2026-11-24T15:00:00+08:00")],
      ["lark:cal:ev-allday", new Date(2026, 10, 25, 0, 0, 0).getTime()],
    ]);
    const err = parseLarkCliEnvelope(errJson({ type: "missing_scope", message: "缺权限", missing_scopes: ["search:message"] }), idFn);
    expect(err.ok).toBe(false);
    if (!err.ok) expect(err.error).toMatchObject({ kind: "missing_scope", missingScopes: ["search:message"] });

    expect(parseLarkAuthStatus(okJson(userAuth()), "default", idFn))
      .toMatchObject({ openId: "ou_self_001", view: { authState: "user_ready", ready: true } });
    for (const [res, state] of [
      [okJson({ appId: "b", identities: { bot: { available: true, tokenStatus: "valid" } } }), "bot_only"],
      [errJson({ type: "keychain_unavailable", message: "locked" }), "keychain_or_token_error"],
      [{ ok: true, stdout: "legacy plain text", stderr: "" }, "cli_error"],
    ] as const) {
      expect(parseLarkAuthStatus(res, "default", idFn).view).toMatchObject({ authState: state, ready: false });
    }

    expect(parseLarkProfileList("* personal\n  enterprise\n")).toEqual(["personal", "enterprise"]);
    const dualIng: Array<{ profile: string; count: number }> = [];
    let lCfg = { enabled: true, selectedProfiles: ["personal", "enterprise"] };
    const dual = mkLarkSvc(null, async (_exe, args) => {
      if (args[0] === "profile" && args[1] === "list") return { ok: true, stdout: "personal\nenterprise\n", stderr: "" };
      if (args.includes("auth") && args.includes("status")) {
        const userName = args.includes("enterprise") ? "工作" : "个人";
        return { ok: true, stdout: JSON.stringify({ brand: "feishu", identities: { user: { available: true, userName } } }), stderr: "" };
      }
      if (args.includes("+agenda")) {
        return {
          ok: true,
          stdout: JSON.stringify({
            events: [
              { event_id: "ev-1", summary: "评审", start_time: Date.now() + 600_000 },
              { event_id: "ev-otp", summary: "验证码 123456", start_time: Date.now() + 600_000 },
            ],
          }),
          stderr: "",
        };
      }
      return { ok: true, stdout: "{}", stderr: "" };
    }, {
      persistedConfig: async () => lCfg,
      saveConfig: async (n) => {
        lCfg = n;
      },
      onEvents: async (profile, events) => {
        dualIng.push({ profile, count: events.length });
      },
    });
    expect(await dual.status({ force: true })).toMatchObject({
      cliAvailable: true,
      profiles: [
        { name: "personal", organizationKind: "personal", ready: true },
        { name: "enterprise", organizationKind: "enterprise", ready: true },
      ],
    });
    expect(await dual.syncNow()).toMatchObject({ syncedProfiles: 2, ingestedCount: 2 });
    expect(dualIng).toEqual([{ profile: "personal", count: 1 }, { profile: "enterprise", count: 1 }]);

    const nowMs = new Date(2026, 10, 24, 17, 30, 0).getTime();
    const cur1 = memCursors();
    const ingested: string[] = [];
    let failFirst = true;
    let searchCalls = 0;
    const mkPage = (p: number) => Array.from({ length: 50 }, (_, i) =>
      rawMsg(`om_msg_${p * 50 + i + 1}`, "oc_main", "ou_p1", "张三", `msg ${p * 50 + i + 1}`, {
        chat_name: "项目群", create_time: "2026-11-24 17:25",
      }));
    const svc1 = mkLarkSvc("kulo-lk-pg-", async (_exe, args) => {
      if (args.includes("auth") && args.includes("status")) {
        await new Promise((r) => setTimeout(r, 15));
        return okJson(userAuth());
      }
      if (args.includes("+chat-list")) {
        return okJson({ chats: [{ chat_id: "oc_main", name: "项目群", chat_mode: "group" }], has_more: false });
      }
      if (args.includes("+messages-search")) {
        searchCalls += 1;
        const tok = args.includes("--page-token") ? args[args.indexOf("--page-token") + 1] : undefined;
        const pages: Record<string, [number, string | null]> = { "": [0, "pt_2"], pt_2: [1, "pt_3"], pt_3: [2, "pt_4"] };
        const [idx, next] = pages[tok ?? ""] ?? [3, null];
        return okJson({ messages: mkPage(idx), has_more: Boolean(next), ...(next ? { page_token: next } : {}) });
      }
      return okJson([]);
    }, {
      now: () => nowMs,
      cursorStore: cur1.store,
      onEvents: async (_p, evs) => {
        if (failFirst) {
          failFirst = false;
          throw new Error("simulated_sqlite_busy");
        }
        let ins = 0;
        for (const e of evs) {
          const k = `${e.nativeEventId}:${e.eventVersion}`;
          if (!ingested.includes(k)) {
            ingested.push(k);
            ins += 1;
          }
        }
        return { inserted: ins, deduplicated: evs.length - ins };
      },
    });
    const [r1, r2] = await Promise.all([svc1.syncNow(), svc1.syncNow()]);
    expect([r1, searchCalls, r1.profiles[0]?.im?.status]).toEqual([r2, 1, "error"]);
    expect(cur1.map.get("cli_test_app:ou_self_001:im")?.completedUntilMs).toBeUndefined();
    const r3 = await svc1.syncNow();
    expect([r3.ingestedCount, r3.profiles[0]?.im?.status, cur1.map.get("cli_test_app:ou_self_001:im")?.pendingWindow?.pageToken])
      .toEqual([150, "partial", "pt_4"]);
    const r4 = await svc1.syncNow();
    expect([r4.ingestedCount, ingested.length, ingested.some((k) => k.startsWith("lark:im:om_msg_151:"))])
      .toEqual([50, 200, true]);
    const doneCur = cur1.map.get("cli_test_app:ou_self_001:im");
    expect([doneCur?.pendingWindow, doneCur?.completedUntilMs]).toEqual([undefined, nowMs]);

    const cur2 = memCursors();
    const collected: RawConnectorEvent[] = [];
    let scope = "im:message:readonly im:chat:read";
    let searchMode: "missing_scope" | "partial_mget" = "missing_scope";
    let probes = 0;
    const svc2 = mkLarkSvc("kulo-lk-deg-", async (_exe, args) => {
      if (args.includes("auth") && args.includes("status")) {
        const at = scope.includes("search:message") ? "2026-11-24T17:40:00+08:00" : "2026-11-24T08:00:00+08:00";
        return okJson(userAuth(scope, at));
      }
      if (args.includes("calendar")) {
        return errJson({ type: "missing_scope", message: "缺日历", missing_scopes: ["calendar:calendar.event:read"] });
      }
      if (args.includes("+chat-list")) {
        const a = { chat_id: "oc_act", name: "项目群", chat_mode: "group" };
        const m = { chat_id: "oc_mut", name: "闲聊", chat_mode: "group" };
        return okJson({ chats: args.includes("--exclude-muted") ? [a] : [a, m], has_more: false });
      }
      if (args.includes("+messages-search")) {
        probes += 1;
        return searchMode === "missing_scope"
          ? errJson({ type: "missing_scope", message: "缺搜索", missing_scopes: ["search:message"] })
          : okJson({ messages: [], message_ids: ["om_mget_1"], note: "require mget", has_more: false });
      }
      if (args.includes("+messages-mget")) {
        return okJson({
          messages: [rawMsg("om_mget_1", "oc_act", "ou_o", "李四", "mget 补回", { chat_name: "项目群", create_time: "2026-11-24 17:29" })],
        });
      }
      if (args.includes("+chat-messages-list")) {
        if (args[args.indexOf("--chat-id") + 1] === "oc_act") {
          const rep = rawMsg("om_rep", "oc_act", "ou_self_001", "本人", "已确认", {
            create_time: "2026-11-24 17:22", reply_to: "om_root", thread_id: "omt_1",
          });
          return okJson({
            messages: [rawMsg("om_root", "oc_act", "ou_o", "李四", "确认吗", { thread_id: "omt_1", thread_has_more: true, thread_replies: [rep] })],
            has_more: false,
          });
        }
        return okJson({ messages: [rawMsg("om_mut", "oc_mut", "ou_o", "王五", "吃啥", { create_time: "2026-11-24 17:21" })], has_more: false });
      }
      return okJson([]);
    }, {
      now: () => nowMs,
      cursorStore: cur2.store,
      onEvents: async (_p, evs) => {
        collected.push(...evs);
        return { inserted: evs.length, deduplicated: 0 };
      },
    });
    const s1 = await svc2.syncNow();
    expect([s1.profiles[0]?.calendar?.status, s1.profiles[0]?.im?.status, cur2.map.get("cli_test_app:ou_self_001:im")?.routeState?.mode])
      .toEqual(["missing_scope", "partial", "chat_list"]);
    expect(collected.find((e) => e.nativeEventId === "lark:im:om_mut")?.messageMeta?.mutedChat).toBe(true);
    expect(collected.find((e) => e.nativeEventId === "lark:im:om_root")?.messageMeta?.mutedChat).toBeUndefined();
    expect(collected.find((e) => e.nativeEventId === "lark:im:om_rep"))
      .toMatchObject({ direction: "outgoing", body: "已确认", messageMeta: { replyToMessageId: "om_root" } });
    await svc2.syncNow();
    expect(probes).toBe(1);
    scope = "im:message:readonly im:chat:read search:message";
    searchMode = "partial_mget";
    const s3 = await svc2.syncNow();
    expect([probes, cur2.map.get("cli_test_app:ou_self_001:im")?.routeState?.mode, s3.profiles[0]?.im?.status])
      .toEqual([2, "search", "partial"]);
    expect(collected.some((e) => e.nativeEventId === "lark:im:om_mget_1")).toBe(true);

    let enabled = false;
    let capturedQ = "";
    const svc3 = mkLarkSvc("kulo-lk-ro-", async (_exe, args) => {
      if (args.includes("auth") && args.includes("status")) return okJson(userAuth());
      if (args.includes("+chat-list")) {
        return okJson({
          chats: [{ chat_id: "oc_p2p", name: "Alice 私聊", chat_mode: "p2p" }, { chat_id: "oc_dev", name: "研发", chat_mode: "group" }],
          has_more: false,
        });
      }
      if (args.includes("+chat-search")) {
        capturedQ = args.find((a) => a.startsWith("--query=")) ?? "";
        return okJson({ chats: [{ chat_id: "oc_old", name: "Alice 历史", chat_mode: "group" }], has_more: false });
      }
      if (args.includes("+chat-messages-list")) {
        return okJson({
          messages: [
            rawMsg("om_1", "oc_p2p", "ou_a", "Alice", `ok ${"A".repeat(700)}`, { chat_type: "p2p", create_time: "2026-11-24 17:10" }),
            rawMsg("om_otp", "oc_p2p", "ou_a", "Alice", "您的验证码为 482910，5分钟有效", { chat_type: "p2p", create_time: "2026-11-24 17:11" }),
            rawMsg("om_2", "oc_p2p", "ou_self_001", "本人", "secret=sk-1234567890abcdefghij", { chat_type: "p2p", create_time: "2026-11-24 17:12" }),
          ],
        });
      }
      return okJson([]);
    }, { persistedConfig: async () => ({ enabled, selectedProfiles: ["work"] }), redact: redactSecret });
    expect((await svc3.listChats()).ok).toBe(false);
    enabled = true;
    expect((await svc3.listChats({ profile: "personal" })).ok).toBe(false);
    expect((await svc3.listChats({ profile: "--help" })).ok).toBe(false);
    expect((await svc3.readChat({ profile: "work", chatId: "../bad" })).ok).toBe(false);
    expect((await svc3.listChats({ profile: "work", query: `Alice${"x".repeat(80)}` })).ok).toBe(true);
    expect(capturedQ.length).toBeLessThanOrEqual("--query=".length + 64);
    expect(((await svc3.listChats({ profile: "work", query: "Alice" })).chats as Array<{ chatId: string }>).map((c) => c.chatId))
      .toEqual(["oc_p2p", "oc_old"]);
    const rr = await svc3.readChat({ profile: "work", chatId: "oc_p2p" });
    expect(rr).toMatchObject({ ok: true, reactionsOmitted: true });
    const msgs = rr.messages as Array<{ messageId: string; direction: string; text: string }>;
    expect(msgs.map((m) => m.messageId)).toEqual(["om_1", "om_2"]);
    expect(msgs[0]!.text.length).toBeLessThanOrEqual(500);
    expect([msgs[1]!.direction, msgs[1]!.text.includes("[REDACTED]"), msgs[1]!.text.includes("sk-1234567890")])
      .toEqual(["outgoing", true, false]);
  });

  it("migrates v2->v3, scrubs recalls from events & FTS, folds shadowed notifications, enforces Valve #1, and gates tools by role", async () => {
    const dir1 = useTempDir("kulo-lk-v3-");
    const v2 = new DatabaseSync(path.join(dir1, "assistant.sqlite"));
    v2.exec(
      "CREATE TABLE events (" +
      "id TEXT PRIMARY KEY, env_id TEXT NOT NULL, driver_id TEXT NOT NULL, stream_id TEXT NOT NULL, " +
      "source_epoch TEXT NOT NULL, native_event_id TEXT NOT NULL, event_version TEXT NOT NULL, " +
      "app_id TEXT NOT NULL, app_label TEXT NOT NULL, thread_hint TEXT, sender TEXT, " +
      "title TEXT NOT NULL, subtitle TEXT, body TEXT NOT NULL, occurred_at INTEGER NOT NULL, " +
      "received_at INTEGER NOT NULL, dedupe_key TEXT NOT NULL, body_pruned_at INTEGER, snapshot_ref TEXT, " +
      "UNIQUE(stream_id, source_epoch, native_event_id, event_version));" +
      "CREATE TABLE digests (" +
      "id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, app_id TEXT NOT NULL, app_label TEXT NOT NULL, " +
      "thread_hint TEXT, category TEXT NOT NULL, disposition TEXT NOT NULL, urgency TEXT NOT NULL, " +
      "digest TEXT NOT NULL, event_ids_json TEXT NOT NULL, situation_key TEXT NOT NULL);" +
      "CREATE VIRTUAL TABLE digests_fts USING fts5(" +
      "digest_id UNINDEXED, digest, app_label, thread_hint, category, tokenize = 'trigram');" +
      "PRAGMA user_version = 2;",
    );
    v2.close();
    const ledger = new AssistantLedger({ stateDir: dir1 });
    registerCleanup(() => ledger.close());
    const now = Date.now();
    const ingest = (
      l: AssistantLedger, batchId: string, events: RawConnectorEvent[], at: number, streamId = "hub:local:lark:default",
    ) => l.ingestBatch("local", makeConnectorBatch({ batchId, driverId: "lark-cli", streamId, events }), idFn, at);
    const rec = (l: AssistantLedger, over: Parameters<AssistantLedger["recordDigest"]>[0]) => l.recordDigest(over, idFn);

    await ledger.larkCursorStore().save({ accountKey: "cli_app:ou_1", channel: "im", completedUntilMs: now - 60_000, updatedAt: now });
    expect((await ledger.larkCursorStore().get("cli_app:ou_1", "im"))?.completedUntilMs).toBe(now - 60_000);
    for (const [i, org] of (["personal", "enterprise"] as const).entries()) {
      const ev = imEv(`om_${org}`, "oc_1", "张三", "收到", now + i * 1_000, { appId: `lark:${org}`, appLabel: `飞书 (${org})` });
      expect((await ingest(ledger, `b-${org}`, [ev], now + i * 1_000, `hub:local:lark:${org}`)).inserted).toHaveLength(1);
    }

    const baseMsg = {
      messageId: "om_sec", chatId: "oc_g", chatType: "group" as const, chatName: "财务",
      senderId: "ou_p", senderName: "小王", msgType: "text", occurredAt: now, mentions: [],
    };
    const mkEv = (content: string, deleted: boolean, updated: boolean) =>
      buildImConnectorEvent({ profile: "default", message: { ...baseMsg, content, deleted, updated }, selfOpenId: "ou_self_001", redact: idFn })!;
    const origEv = mkEv("报价八十五万", false, false);
    expect(mkEv("更正", false, true).eventVersion).not.toBe(origEv.eventVersion);
    const ins1 = await ingest(ledger, "b-orig", [origEv], now);
    await rec(ledger, {
      createdAt: now, appId: "lark:default", appLabel: "飞书", threadHint: "oc_g", category: "message",
      disposition: "archive", urgency: "low", digest: "报价八十五万",
      eventIds: [ins1.inserted[0]!.id], situationKey: "lark:default:oc_g", driverId: "lark-cli", direction: "incoming",
    });
    expect(await ledger.searchDigests({ query: "八十五万" })).toHaveLength(1);
    await ingest(ledger, "b-rec", [mkEv("", true, false)], now + 5_000);
    expect((await ledger.readEventsByIds([ins1.inserted[0]!.id], idFn))[0])
      .toMatchObject({ body: "[消息已撤回]", messageMeta: { deleted: true } });
    expect(await ledger.searchDigests({ query: "八十五万" })).toHaveLength(0);

    const lFold = mkLedger("kulo-lk-fold-");
    for (const [dt, appId, appLabel, threadHint, digest, eid, driverId, dir] of [
      [-30_000, "com.electron.lark", "飞书", "张三", "[飞书] 张三：下午三点评审方案", "e-n1", "macos-notifications", undefined],
      [-10_000, "lark:personal", "飞书 (personal)", "oc_p2p_zs", "张三问下午三点评审方案", "e-c1", "lark-cli", "incoming"],
      [-20_000, "com.bytedance.feishu", "飞书", "王总", "[飞书] 王总：下周报销", "e-n2", "macos-notifications", undefined],
      [-5_000, "lark:enterprise", "飞书 (enterprise)", "oc_ent", "同步 OKR", "e-c2", "lark-cli", "incoming"],
    ] as const) {
      await rec(lFold, {
        createdAt: now + dt, appId, appLabel, threadHint, category: "message", disposition: "archive", urgency: "low",
        digest, eventIds: [eid], situationKey: `${appId}:${threadHint}`, driverId, ...(dir ? { direction: dir } : {}),
      });
    }
    expect((await lFold.searchDigests({ appId: "飞书", limit: 20 })).map((d) => d.appId))
      .toEqual(["lark:enterprise", "lark:personal", "com.bytedance.feishu"]);
    const rawAll = await lFold.searchDigests({ appId: "飞书", limit: 20, foldShadowedNotifications: false });
    expect([rawAll.length, foldShadowedAssistantDigests(rawAll, 20).length]).toEqual([4, 3]);
    expect((await lFold.searchDigests({ appId: "lark:enterprise", limit: 20 })).map((d) => d.appId))
      .toEqual(["lark:enterprise"]);

    const baseP = {
      digest: "摘要", category: "message", disposition: "notify_brain" as const,
      urgency: "high" as const, situationKey: "lark:default:oc_1", title: "飞书",
    };
    const lCtx = { appId: "lark:default", appLabel: "飞书" };
    expect(normalizeSorterDisposition({ ...baseP, disposition: "noise" }, { ...lCtx, direction: "outgoing" }))
      .toMatchObject({ disposition: "archive", urgency: "low" });
    for (const [meta, disp] of [
      [{ backfill: true }, "archive"], [{ mutedChat: true }, "archive"],
      [{ mutedChat: true, mentionsMe: true }, "notify_brain"], [{ mentionsAll: true }, "archive"],
    ] as const) {
      expect(normalizeSorterDisposition(baseP, { ...lCtx, messageMeta: meta }).disposition).toBe(disp);
    }

    const lValve = mkLedger("kulo-lk-v-");
    let llmCalls = 0;
    const escalated: string[] = [];
    const sorter = new AssistantSorter({
      ledger: lValve,
      ambientModel: {
        completeZeroToolJson: async () => {
          llmCalls += 1;
          return JSON.stringify({
            digest: "提问", category: "work", disposition: "notify_brain",
            urgency: "high", situationKey: "lark:default:oc_grp", title: "群",
          });
        },
      } as never,
      redact: idFn, coalesceWindowMs: 5, maxCoalesceMs: 10,
      onNotifyBrain: ({ digest }) => escalated.push(digest.situationKey),
    });
    registerCleanup(() => sorter.close());
    const grpMeta = (messageId: string, ex: Record<string, unknown> = {}) => ({
      chatId: "oc_grp", chatType: "group" as const, messageId, ...ex,
    });
    const bVal = await ingest(lValve, "b-par", [
      imEv("om_qa", "oc_grp", "项目群", "时间？", now - 4_000, { sender: "A", messageMeta: grpMeta("om_qa", { threadId: "t_a" }) }),
      imEv("om_qb", "oc_grp", "项目群", "地址？", now - 3_000, { sender: "B", messageMeta: grpMeta("om_qb", { threadId: "t_b" }) }),
      imEv("om_rb", "oc_grp", "项目群", "浦东路", now - 2_000, {
        sender: "我", direction: "outgoing", messageMeta: grpMeta("om_rb", { replyToMessageId: "om_qb", threadId: "t_b" }),
      }),
      imEv("om_mc", "oc_mut", "免打扰", "紧急", now - 1_000, {
        sender: "C", messageMeta: { chatId: "oc_mut", chatType: "group", messageId: "om_mc", mutedChat: true },
      }),
    ], now);
    sorter.enqueue(bVal.inserted);
    await new Promise((r) => setTimeout(r, 60));
    await sorter.flushAll();
    expect([llmCalls, escalated.length]).toEqual([3, 2]);
    const vDigs = await lValve.searchDigests({ appId: "飞书", limit: 20, foldShadowedNotifications: false });
    expect(vDigs.find((d) => d.direction === "outgoing")?.digest).toContain("我在「项目群」回复：浦东路");
    expect(vDigs.find((d) => d.threadHint === "oc_mut")?.disposition).toBe("archive");

    await ingest(lValve, "b-cr", [
      imEv("om_rec", "oc_p2p_r", "老王", "重启前回复", now, {
        sender: "我", direction: "outgoing", messageMeta: { chatId: "oc_p2p_r", chatType: "p2p", messageId: "om_rec" },
      }),
    ], now + 1_000);
    expect(await sorter.recoverUndigested(now - 60_000)).toBe(1);
    await sorter.flushAll();
    expect([llmCalls, (await lValve.searchDigests({ query: "重启前回复" })).length]).toEqual([3, 1]);

    const lGate = mkLedger("kulo-lk-g-");
    const ingG = await ingest(lGate, "b-g", [
      imEv("om_g1", "oc_p2p_1", "张三", "合同盖章", now, {
        subtitle: "私聊", messageMeta: { chatId: "oc_p2p_1", chatType: "p2p", messageId: "om_g1" },
      }),
    ], now);
    await rec(lGate, {
      createdAt: now, appId: "lark:default", appLabel: "飞书", threadHint: "oc_p2p_1", category: "work",
      disposition: "archive", urgency: "low", digest: "合同盖章",
      eventIds: [ingG.inserted[0]!.id], situationKey: "lark:default:oc_p2p_1", driverId: "lark-cli", direction: "incoming",
    });
    let listCalled = 0;
    const noop = async () => ({}) as never;
    const ext = createAssistantToolsExtension(() => ({
      ledger: lGate, sparkMail: {} as never, homeAssistant: {} as never,
      larkConnector: {
        status: async () => ({ installed: true, enabled: true, selectedProfiles: ["default"], profiles: [] }),
        syncNow: async () => ({ syncedProfiles: 1, ingestedCount: 0, deduplicatedCount: 0, profiles: [] }),
        listChats: async () => {
          listCalled += 1;
          return { ok: true, untrustedData: true, chats: [{ chatId: "oc_p2p_1", name: "张三", chatMode: "p2p" }] };
        },
        readChat: async () => ({ ok: true, untrustedData: true, messages: [] }),
        searchMessages: async () => ({ ok: true, untrustedData: true, messages: [] }),
      } as never,
      redact: idFn, workspaceSnapshot: noop, configureNotifications: noop, configureSpark: noop,
      configureHomeAssistant: noop, configureLark: noop, proposeDecisionCard: noop, configureBackgroundModel: noop,
    }));
    type ExecTool = {
      execute: (a: Record<string, unknown>, api: Record<string, unknown>, c: unknown) =>
        Promise<{ isError?: boolean; output: Array<{ text: string }> }>;
    };
    const getTool = (n: string) => ext.tools!.find((t) => t.name === n) as unknown as ExecTool;
    const mkApi = (conversationId: number) => ({
      conversationId,
      snapshot: async (doc: unknown) =>
        doc === KuloStateDoc
          ? {
              mainConversationId: 1, topics: { "topic-3488": { id: "topic-3488", conversationId: 3488 } },
              conversationToTopic: { "1": "root", "3488": "topic-3488" }, conversationToTicket: {}, conversationToSubagent: {},
            }
          : doc === SettingsAssistantDoc
            ? { conversationId: 77, archivedConversationIds: [] }
            : undefined,
    });
    const bridge = getTool("kulo_lark_bridge");
    const digests = getTool("kulo_assistant_digests");
    const evRead = getTool("kulo_assistant_event_read");
    expect((await bridge.execute({ action: "status" }, mkApi(77), BG)).isError).toBeUndefined();
    for (const [tool, args] of [
      [bridge, { action: "list_chats" }],
      [bridge, { action: "read_chat", chat_id: "oc_p2p_1" }],
      [bridge, { action: "search_messages", query: "合同" }],
      [digests, { app: "飞书" }],
      [evRead, { event_ids: [ingG.inserted[0]!.id] }],
    ] as const) {
      expect((await tool.execute(args as Record<string, unknown>, mkApi(77), BG)).isError).toBe(true);
    }
    expect(listCalled).toBe(0);
    expect((await bridge.execute({ action: "list_chats" }, mkApi(9999), BG)).isError).toBe(true);
    expect((await digests.execute({ app: "飞书" }, mkApi(9999), BG)).isError).toBe(true);
    expect((await bridge.execute({ action: "list_chats" }, mkApi(3488), BG)).isError).toBeUndefined();
    expect(listCalled).toBe(1);
    const okDig = await digests.execute({ app: "飞书" }, mkApi(3488), BG);
    expect(JSON.parse(okDig.output[0]!.text).digests[0])
      .toMatchObject({ threadHint: "oc_p2p_1", driverId: "lark-cli", direction: "incoming" });
    const okEv = await evRead.execute({ event_ids: [ingG.inserted[0]!.id] }, mkApi(3488), BG);
    expect(JSON.parse(okEv.output[0]!.text).events[0])
      .toMatchObject({ title: "张三", subtitle: "私聊", direction: "incoming", messageMeta: { chatId: "oc_p2p_1" } });
  });
});

describe.skipIf(process.platform !== "darwin")("macOS notification center sensor & bplist00 parser", () => {
  const mkBplist = (obj: Record<string, unknown>): Buffer => {
    const r = spawnSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "--", "-"], {
      input: JSON.stringify(obj), maxBuffer: 1024 * 1024,
    });
    if (r.status !== 0 || !Buffer.isBuffer(r.stdout) || r.stdout.length < 40) throw new Error("plutil unavailable");
    return r.stdout;
  };
  const NOTIF_SQL = [
    "PRAGMA journal_mode = WAL;",
    "CREATE TABLE app (app_id INTEGER PRIMARY KEY, identifier TEXT NOT NULL);",
    "CREATE TABLE record (rec_id INTEGER PRIMARY KEY AUTOINCREMENT, app_id INTEGER NOT NULL, delivered_date REAL, data BLOB NOT NULL);",
  ].join(" ");
  const mkDb = (dbPath: string, sql = NOTIF_SQL): DatabaseSync => {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec(sql);
    return db;
  };
  const addNotif = (db: DatabaseSync, appId: string, p: { title?: string; subtitle?: string; body?: string; thread?: string }) => {
    let row = db.prepare("SELECT app_id FROM app WHERE identifier = ?").get(appId) as { app_id?: number } | undefined;
    if (!row?.app_id) {
      row = { app_id: Number(db.prepare("INSERT INTO app (identifier) VALUES (?)").run(appId).lastInsertRowid) };
    }
    const req: Record<string, string> = {};
    if (p.title) req.titl = p.title;
    if (p.subtitle) req.subt = p.subtitle;
    if (p.body) req.body = p.body;
    if (p.thread) req.thrd = p.thread;
    const blob = mkBplist({ app: appId, req });
    return Number(db.prepare("INSERT INTO record (app_id, delivered_date, data) VALUES (?, ?, ?)").run(row.app_id, 785_000_000, blob).lastInsertRowid);
  };
  const mkSensor = (prefix: string, sql?: string) => {
    const root = useTempDir(prefix);
    const dbPath = path.join(root, "db2", "db");
    let db = mkDb(dbPath, sql);
    const batches: ConnectorEventBatch[] = [];
    const sensor = new MacOsNotificationSensor({
      envId: "local", envName: "Test Mac", privateDir: path.join(root, ".kulo-env"),
      databasePath: dbPath, pollIntervalMs: 60_000, onStatus: () => {}, onBatch: (b) => batches.push(b),
    });
    registerCleanup(() => {
      sensor.close();
      db.close();
    });
    return {
      sensor, batches,
      get db() {
        return db;
      },
      recreateDb() {
        db.close();
        fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
        db = mkDb(dbPath);
      },
    };
  };

  it("parses bplist00 UTF-16, filters OTP/1Password/muted on WAL, enforces ACK/hubId/gapDetected, and fails closed on bad schema", async () => {
    const blob = mkBplist({ app: WX, req: { titl: "研发群", subt: "张三", body: "评审会", thrd: "chat_123" } });
    expect(extractNotificationPlist(new Uint8Array(blob)))
      .toMatchObject({ appId: WX, title: "研发群", subtitle: "张三", body: "评审会", threadId: "chat_123" });
    expect(() => parseBinaryPlist(new Uint8Array(10))).toThrow("bplist_invalid_size");
    expect(() => parseBinaryPlist(new Uint8Array(300 * 1024))).toThrow("bplist_invalid_size");
    expect(extractNotificationPlist(new Uint8Array(Buffer.from("not-a-plist-at-all-padding-padding-padding-padding")))).toBeNull();

    const s1 = mkSensor("kulo-macos-n-");
    addNotif(s1.db, WX, { title: "旧", body: "旧" });
    s1.sensor.setHubIdentity("hub-A");
    s1.sensor.configure({ driverId: "macos-notifications", enabled: true, mutedApps: ["com.example.muted"] });
    await new Promise((r) => setTimeout(r, 80));
    expect([s1.sensor.status.permission, s1.batches.length]).toEqual(["granted", 0]);

    addNotif(s1.db, "com.apple.MobileSMS", { title: "10690000", body: "您的验证码是 482910，5分钟有效" });
    addNotif(s1.db, "com.1password.1password", { title: "1Password", body: "Vault unlocked" });
    addNotif(s1.db, "com.example.muted", { title: "Promo", body: "Buy now" });
    const vId = addNotif(s1.db, WX, { title: "李总", body: "合同", thread: "wx-li" });
    await s1.sensor.scanNow();
    expect(s1.batches).toHaveLength(1);
    expect(s1.batches[0]!.events[0])
      .toMatchObject({ nativeEventId: String(vId), appId: WX, appLabel: "微信", title: "李总", threadHint: "wx-li" });

    const sId = addNotif(s1.db, "com.tencent.qq", { title: "技术群", body: "打包" });
    await s1.sensor.scanNow();
    expect(s1.batches).toHaveLength(1);
    const ackB = (b: ConnectorEventBatch) => s1.sensor.handleAck({
      batchId: b.batchId, driverId: "macos-notifications", streamId: b.streamId,
      sourceEpoch: b.sourceEpoch, cursorAfter: b.cursorAfter, status: "accepted",
    });
    ackB(s1.batches[0]!);
    await new Promise((r) => setTimeout(r, 80));
    expect(s1.batches[1]!.events[0]).toMatchObject({ nativeEventId: String(sId), appId: "com.tencent.qq", appLabel: "QQ" });
    ackB(s1.batches[1]!);
    s1.sensor.setHubIdentity("hub-B");
    await s1.sensor.scanNow();
    expect(s1.batches).toHaveLength(2);

    const g = mkSensor("kulo-macos-g-");
    g.sensor.setHubIdentity("hub-A");
    for (let i = 0; i < 5; i += 1) addNotif(g.db, WX, { title: "A", body: `old-${i}` });
    g.sensor.configure({ driverId: "macos-notifications", enabled: true, mutedApps: [] });
    await new Promise((r) => setTimeout(r, 60));
    expect(g.batches).toHaveLength(0);
    g.recreateDb();
    addNotif(g.db, WX, { title: "新库", body: "重建后第一条" });
    await g.sensor.scanNow();
    expect(g.batches[0]).toMatchObject({ gapDetected: true, events: [{ body: "重建后第一条" }] });
    expect(mkSensor("kulo-macos-b-", "CREATE TABLE weird (id INTEGER PRIMARY KEY);").sensor.status.permission)
      .toBe("unsupported_schema");
  });
});
