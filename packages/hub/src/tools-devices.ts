import { randomBytes } from "node:crypto";
import { defineExtension, section } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import type { PreparedDeviceRoleChange } from "@kulo/env";
import { defineJsonTool, optStr, reqStr, strEnum, toolObj } from "./core/tool-helpers.js";
import { compact } from "./core/validation.js";
import { DEVICES_INTERCONNECTION_GUIDE } from "./prompts/surfaces.js";
import type { DeviceAssistantOperation } from "./settings-doc.js";

const JOIN_TTL_MS = 10 * 60_000;
type View = P.DeviceInterconnectionView;
type Action = P.SettingsAssistantAction;
interface StagedJoin extends P.DeviceChatInvitation { ref: string; expiresAt: number }

export class DeviceJoinStaging {
  readonly #m = new Map<string, StagedJoin>();
  #expire(now = Date.now()) { for (const [k, v] of this.#m) if (now >= v.expiresAt) this.#m.delete(k); }
  get hasActive() { this.#expire(); return this.#m.size > 0; }

  stage(hubUrl: string, inviteToken: string, now = Date.now(), id: Pick<P.DeviceChatInvitation, "spkiSHA256" | "hubId"> = {}): StagedJoin {
    this.#expire(now);
    for (const e of this.#m.values()) {
      if (e.hubUrl === hubUrl && e.inviteToken === inviteToken && e.spkiSHA256 === id.spkiSHA256 && e.hubId === id.hubId) {
        e.expiresAt = now + JOIN_TTL_MS; return e;
      }
    }
    while (this.#m.size >= 128) this.#m.delete(this.#m.keys().next().value!);
    const ref = `join_${randomBytes(8).toString("hex")}`;
    const entry: StagedJoin = compact({ ref, hubUrl, inviteToken, expiresAt: now + JOIN_TTL_MS, ...id });
    this.#m.set(ref, entry);
    return entry;
  }

  resolve(ref: string, now = Date.now()): StagedJoin {
    this.#expire(now);
    const e = this.#m.get(ref.trim());
    if (!e) throw new Error("设备配对凭证不存在或已过期，请重新生成并粘贴接入命令。");
    return e;
  }

  consume(ref: string) { this.#m.delete(ref.trim()); }

  sealText(text: string, rememberSecrets?: (v: readonly string[]) => void): { text: string; joinRef?: string; hubUrl?: string } {
    const ms = P.extractDeviceJoinMatches(text);
    if (!ms.length) return { text };
    rememberSecrets?.([...new Set(ms.map((m) => m.inviteToken))]);
    let out = text;
    for (let i = ms.length - 1; i >= 0; i--) out = `${out.slice(0, ms[i]!.tokenStart)}${P.SENSITIVE_TEXT_REDACTION}${out.slice(ms[i]!.tokenEnd)}`;
    const f = ms[0]!;
    if (ms.some((m) => m.hubUrl !== f.hubUrl || m.inviteToken !== f.inviteToken || m.spkiSHA256 !== f.spkiSHA256)) {
      return { text: `${out}\n[Multiple distinct device pairing commands detected; please paste a single invitation command]` };
    }
    const s = this.stage(f.hubUrl, f.inviteToken, Date.now(), { spkiSHA256: f.spkiSHA256, hubId: P.parseStandaloneDeviceInvitation(text)?.hubId });
    return { text: `${out}\n[Device join staged: join_ref=${s.ref} hub=${s.hubUrl}]`, joinRef: s.ref, hubUrl: s.hubUrl };
  }
}

export interface HubDeviceController {
  inspectUpdate?: import("./device-updates.js").DeviceUpdateCoordinator["inspectUpdate"];
  view(clientId?: string): View;
  setEnabled(enabled: boolean, force?: boolean, clientId?: string): Promise<View>;
  rename(deviceId: string, name: string, clientId?: string): Promise<View>;
  createInvitation(i: { hubUrl?: string; name?: string }): Promise<{ id: string; deviceId: string; hubUrl: string; expiresAt: number }>;
  inspectSshCredential?(id: string): { connection?: P.ConnectionRecordView; boundDevice?: { id: string; name: string }; eligible: boolean; reason?: string };
  addSsh(req: P.DeviceSshAddRequest): Promise<P.InterconnectedDevice | undefined>;
  removeDevice(deviceId: string, force?: boolean): Promise<void>;
  canSwitchRole(): boolean;
  joinPeer?(i: P.DeviceChatInvitation, force: boolean, id: string): Promise<PreparedDeviceRoleChange>;
  resumeJoin?(id: string, hubUrl: string, force: boolean): Promise<PreparedDeviceRoleChange | undefined>;
  canResumeJoin?(id: string, hubUrl: string): boolean;
  roleStatus?(id: string): P.DeviceRoleTransition | undefined;
}

export interface DeviceAssistantHost {
  readDevices(): Promise<View | { unavailable: true }>;
  proposeDeviceOperation(i: {
    commandId: string; title: string; description?: string; changes: string[];
    operation: DeviceAssistantOperation; clientOperation?: Action["clientOperation"]; autoNavigateMachines?: boolean;
  }): Promise<Action>;
  applyImmediateDeviceChange(cmdId: string, run: (ctrl: HubDeviceController, cid: string) => Promise<{
    title: string; changes: string[]; result: unknown; pendingOperation?: { description?: string; operation: DeviceAssistantOperation };
  }>): Promise<{ action: Action; result?: unknown }>;
  resolveStagedJoin(ref: string): { hubUrl: string };
  openDeviceDialog(intent: "add-device" | "join-device", cmdId: string): Promise<Action>;
  hasRunningLocalTasks(): Promise<boolean>;
}

export function createDeviceToolsExtension(host: () => DeviceAssistantHost) {
  const propose = async (i: Parameters<DeviceAssistantHost["proposeDeviceOperation"]>[0]) => ({
    action: await host().proposeDeviceOperation(i), status: "awaiting_user_confirmation" as const,
  });
  return defineExtension({
    name: "kulo-device-tools",
    sections: [section("kulo_devices_guide", () => DEVICES_INTERCONNECTION_GUIDE, { tag: false })],
    tools: [
      defineJsonTool({
        name: "kulo_devices_manage",
        description: "Manage device interconnection: enable, disable, rename, invite, or propose remove.",
        parameters: toolObj({
          action: strEnum(["enable", "disable", "rename", "invite", "remove"]),
          device_id: optStr("Device ID ('local' for Hub)."), name: optStr("Display name."), hub_url: optStr("Hub URL."),
        }),
        async execute(args, api) {
          const h = host();
          if (args.action === "remove") {
            const deviceId = args.device_id?.trim(), cur = await h.readDevices();
            const pri = "primaryNodeId" in cur ? cur.primaryNodeId : undefined;
            if (!deviceId || deviceId === "local" || (pri && deviceId === pri)) throw new Error("请指定要移除的已连接设备 ID（不能移除主机）。");
            const label = ("devices" in cur ? cur.devices.find((i) => i.id === deviceId)?.name : undefined) ?? deviceId;
            return {
              action: await h.proposeDeviceOperation({
                commandId: api.callId, title: `移除设备 ${label}`, description: "这台设备的执行连接和界面访问将被撤销。",
                changes: [`移除设备：${label} (${deviceId})`], operation: { kind: "device-remove", deviceId },
              }),
            };
          }
          if (args.action === "invite" && !args.hub_url?.trim()) {
            return { action: await h.openDeviceDialog("add-device", api.callId), note: "已在页面打开添加设备弹窗。" };
          }
          return h.applyImmediateDeviceChange(api.callId, async (ctrl, cid) => {
            if (args.action === "enable" || args.action === "disable") {
              const cur = await h.readDevices(), joined = !("unavailable" in cur) && cur.role === "joined";
              if (args.action === "enable") {
                if (joined && cur.enabled) return { title: "设备互联已开启", changes: [`主机「${cur.hubName}」设备互联已开启`], result: cur };
                return { title: "开启设备互联", changes: ["设备互联：关闭 → 开启"], result: await ctrl.setEnabled(true, false, cid) };
              }
              if (joined) throw new Error(`关闭主机「${cur.hubName}」的设备互联会立即断开当前设备连接且无法远程恢复；如需断开当前设备请使用 kulo_devices_leave，如需彻底关闭互联请在主机「${cur.hubName}」上操作。`);
              try { return { title: "关闭设备互联", changes: ["设备互联：开启 → 关闭"], result: await ctrl.setEnabled(false, false, cid) }; }
              catch (e) {
                if (e && typeof e === "object" && "code" in e && e.code === "remote_tasks_running") {
                  return {
                    title: "关闭设备互联", changes: ["中断正在执行的远程任务并关闭设备互联"], result: { status: "confirmation_required" },
                    pendingOperation: { description: "当前有正在远程设备上执行的任务，确认关闭将中断这些远程任务（已添加设备会保留）。", operation: { kind: "device-disable" } },
                  };
                }
                throw e;
              }
            }
            if (args.action === "rename") {
              const id = args.device_id?.trim() || "local", name = args.name?.trim();
              if (!name) throw new Error("请提供新的设备或主机名称。");
              const view = await ctrl.rename(id, name, cid);
              return { title: `重命名${id === "local" || id === view.primaryNodeId ? "主机" : "设备"}为 ${name}`, changes: [`名称 → ${name}`], result: view };
            }
            const created = await ctrl.createInvitation({ hubUrl: args.hub_url?.trim(), name: args.name?.trim() });
            await h.openDeviceDialog("add-device", `${api.callId}:dialog`);
            return { title: "已准备设备接入窗口", changes: [`主脑地址：${created.hubUrl}`], result: { ...created, note: "已在左侧打开添加设备窗口，用户可直接复制接入命令或给 Agent 的指令。" } };
          });
        },
      }),
      defineJsonTool({
        name: "kulo_devices_ssh_add",
        description: "Propose adding a device via a verified SSH credential.",
        parameters: toolObj({ connection_id: reqStr("SSH credential ID."), name: optStr("Display name."), root_dir: optStr("Workspace dir.") }),
        async execute(args, api) {
          const h = host(), cur = await h.readDevices();
          if ("unavailable" in cur) throw new Error("当前环境不支持设备互联管理。");
          const connectionId = args.connection_id.trim();
          return h.applyImmediateDeviceChange(`${api.callId}:inspect`, async (ctrl) => {
            const check = ctrl.inspectSshCredential?.(connectionId);
            if (!check?.eligible || !check.connection) throw new Error(check?.reason ?? "请先在「连接与凭据」中添加并验证该 SSH 凭据。");
            const t = check.connection, name = args.name?.trim() || t.name, rootDir = args.root_dir?.trim() || undefined;
            const ep = `${t.username ? `${t.username}@` : ""}${t.host ?? ""}:${t.port ?? 22}`;
            return {
              title: `${cur.role === "joined" ? `通过主机 ${cur.hubName} ` : ""}通过 SSH 凭据接入 ${name}`,
              changes: [...(cur.role === "joined" ? [`执行主机：${cur.hubName}`] : []), `SSH 凭据：${t.name}（${ep}）`, ...(rootDir ? [`工作目录：${rootDir}`] : [])],
              result: { connectionId, name, hubName: cur.hubName, status: "awaiting_user_confirmation" },
              pendingOperation: { description: `确认后将使用已验证的 SSH 凭据在远端安装并接入主机「${cur.hubName}」。`, operation: compact({ kind: "device-ssh-add" as const, connectionId, name: args.name?.trim() || undefined, rootDir }) },
            };
          });
        },
      }),
      defineJsonTool({
        name: "kulo_devices_join",
        description: "Join a Hub via join_ref, or open the join dialog.",
        parameters: toolObj({ join_ref: optStr("Staged join ref.") }),
        async execute(args, api) {
          const h = host(), ref = args.join_ref?.trim();
          if (!ref) return { action: await h.openDeviceDialog("join-device", api.callId), note: "已在设备互联页打开「接入现有主机」弹窗，请粘贴主机生成的接入命令。" };
          const staged = h.resolveStagedJoin(ref), hasTasks = await h.hasRunningLocalTasks();
          return propose({
            commandId: api.callId, title: `接入主机 ${staged.hubUrl}`,
            description: hasTasks
              ? "本机当前有未结束的本地任务。确认接入后将停止本机独立 Hub 服务（本地历史数据保留），并切换为所选主机的从属设备。"
              : "确认后本机将作为从属设备连接至该主机，并停止本机独立 Hub 服务（本地历史数据保留，断开连接后可随时恢复）。",
            changes: [`目标主机：${staged.hubUrl}`, "运行模式：本机独立主机 → 接入远程主机（Peer）"],
            operation: { kind: "device-join", hubUrl: staged.hubUrl, joinRef: ref, force: hasTasks },
            clientOperation: "join-device", autoNavigateMachines: true,
          });
        },
      }),
      defineJsonTool({
        name: "kulo_devices_leave",
        description: "Propose disconnecting from remote Hub and restoring standalone mode.",
        parameters: toolObj({}),
        execute: (_args, api) => propose({
          commandId: api.callId, title: "断开当前主机并恢复独立运行",
          description: "确认后本客户端将断开与远程主机的连接，并在本机重新启动独立 Hub 服务。",
          changes: ["运行模式：接入远程主机（Peer） → 本机独立主机"],
          operation: { kind: "device-leave" }, clientOperation: "leave-device", autoNavigateMachines: true,
        }),
      }),
    ],
  });
}
