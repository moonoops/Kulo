import { randomBytes } from "node:crypto";
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  SENSITIVE_TEXT_REDACTION,
  extractDeviceJoinMatches,
  parseStandaloneDeviceInvitation,
  type ConnectionRecordView,
  type DeviceChatInvitation,
  type DeviceInterconnectionView,
  type DeviceRoleTransition,
  type DeviceSshAddRequest,
  type InterconnectedDevice,
  type SettingsAssistantAction,
} from "@kulo/protocol";
import type { DeviceAssistantOperation } from "./settings-doc.js";
import type { PreparedDeviceRoleChange } from "@kulo/env";
import { DEVICES_INTERCONNECTION_GUIDE } from "./prompts.js";

const JOIN_STAGING_TTL_MS = 10 * 60_000;
const MAX_STAGED_JOINS = 128;

interface StagedDeviceJoin extends DeviceChatInvitation {
  ref: string;
  expiresAt: number;
}

export class DeviceJoinStaging {
  readonly #entries = new Map<string, StagedDeviceJoin>();

  #expire(now = Date.now()): void {
    for (const [key, entry] of this.#entries) {
      if (now >= entry.expiresAt) this.#entries.delete(key);
    }
  }

  get hasActive(): boolean {
    this.#expire();
    return this.#entries.size > 0;
  }

  stage(hubUrl: string, inviteToken: string, now = Date.now(), identity: Pick<DeviceChatInvitation, "spkiSHA256" | "hubId"> = {}): StagedDeviceJoin {
    this.#expire(now);
    for (const existing of this.#entries.values()) {
      if (existing.hubUrl === hubUrl && existing.inviteToken === inviteToken &&
          existing.spkiSHA256 === identity.spkiSHA256 && existing.hubId === identity.hubId) {
        existing.expiresAt = now + JOIN_STAGING_TTL_MS;
        return existing;
      }
    }
    while (this.#entries.size >= MAX_STAGED_JOINS) {
      const oldest = this.#entries.keys().next().value;
      if (!oldest) break;
      this.#entries.delete(oldest);
    }
    const ref = `join_${randomBytes(8).toString("hex")}`;
    const created: StagedDeviceJoin = { ref, hubUrl, inviteToken, expiresAt: now + JOIN_STAGING_TTL_MS,
      ...(identity.spkiSHA256 !== undefined ? { spkiSHA256: identity.spkiSHA256 } : {}),
      ...(identity.hubId !== undefined ? { hubId: identity.hubId } : {}),
    };
    this.#entries.set(ref, created);
    return created;
  }

  resolve(ref: string, now = Date.now()): StagedDeviceJoin {
    this.#expire(now);
    const entry = this.#entries.get(ref.trim());
    if (!entry) throw new Error("设备配对凭证不存在或已过期，请重新生成并粘贴接入命令。");
    return entry;
  }

  consume(ref: string): void {
    this.#entries.delete(ref.trim());
  }

  sealText(text: string, rememberSecrets?: (values: readonly string[]) => void): { text: string; joinRef?: string; hubUrl?: string } {
    const matches = extractDeviceJoinMatches(text);
    if (matches.length === 0) return { text };
    const tokens = Array.from(new Set(matches.map((item) => item.inviteToken)));
    rememberSecrets?.(tokens);
    let sanitized = text;
    for (let index = matches.length - 1; index >= 0; index--) {
      const match = matches[index]!;
      sanitized = `${sanitized.slice(0, match.tokenStart)}${SENSITIVE_TEXT_REDACTION}${sanitized.slice(match.tokenEnd)}`;
    }
    const first = matches[0]!;
    const ambiguous = matches.some((item) => item.hubUrl !== first.hubUrl || item.inviteToken !== first.inviteToken || item.spkiSHA256 !== first.spkiSHA256);
    if (ambiguous) {
      return { text: `${sanitized}\n[Multiple distinct device pairing commands detected; please paste a single invitation command]` };
    }
    const staged = this.stage(first.hubUrl, first.inviteToken, Date.now(), {
      spkiSHA256: first.spkiSHA256, hubId: parseStandaloneDeviceInvitation(text)?.hubId,
    });
    return {
      text: `${sanitized}\n[Device join staged: join_ref=${staged.ref} hub=${staged.hubUrl}]`,
      joinRef: staged.ref,
      hubUrl: staged.hubUrl,
    };
  }
}

export interface HubDeviceController {
  view(clientId?: string): DeviceInterconnectionView;
  setEnabled(enabled: boolean, force?: boolean, clientId?: string): Promise<DeviceInterconnectionView>;
  rename(deviceId: string, name: string, clientId?: string): Promise<DeviceInterconnectionView>;
  createInvitation(input: { hubUrl?: string; name?: string }): Promise<{ id: string; deviceId: string; hubUrl: string; expiresAt: number }>;
  inspectSshCredential?(connectionId: string): {
    connection?: ConnectionRecordView;
    boundDevice?: { id: string; name: string };
    eligible: boolean;
    reason?: string;
  };
  addSsh(request: DeviceSshAddRequest): Promise<InterconnectedDevice | undefined>;
  removeDevice(deviceId: string, force?: boolean): Promise<void>;
  canSwitchRole(): boolean;
  joinPeer?(input: DeviceChatInvitation, force: boolean, id: string): Promise<PreparedDeviceRoleChange>;
  resumeJoin?(id: string, hubUrl: string, force: boolean): Promise<PreparedDeviceRoleChange | undefined>;
  canResumeJoin?(id: string, hubUrl: string): boolean;
  roleStatus?(id: string): DeviceRoleTransition | undefined;
}

export interface DeviceAssistantHost {
  readDevices(): Promise<DeviceInterconnectionView | { unavailable: true }>;
  proposeDeviceOperation(input: {
    commandId: string;
    title: string;
    description?: string;
    changes: string[];
    operation: DeviceAssistantOperation;
    clientOperation?: SettingsAssistantAction["clientOperation"];
    autoNavigateMachines?: boolean;
  }): Promise<SettingsAssistantAction>;
  applyImmediateDeviceChange(commandId: string, run: (controller: HubDeviceController, clientId: string) => Promise<{
    title: string;
    changes: string[];
    result: unknown;
    pendingOperation?: { description?: string; operation: DeviceAssistantOperation };
  }>): Promise<{ action: SettingsAssistantAction; result?: unknown }>;
  resolveStagedJoin(joinRef: string): { hubUrl: string };
  openDeviceDialog(intent: "add-device" | "join-device", commandId: string): Promise<SettingsAssistantAction>;
  hasRunningLocalTasks(): Promise<boolean>;
}

export function createDeviceToolsExtension(host: () => DeviceAssistantHost) {
  const jsonResult = (value: unknown) => ({ output: [{ type: "text" as const, text: JSON.stringify(value) }] });

  return defineExtension({
    name: "kulo-device-tools",
    sections: [
      section("kulo_devices_guide", () => DEVICES_INTERCONNECTION_GUIDE, { tag: false }),
    ],
    tools: [
      defineTool({
        name: "kulo_devices_manage",
        description: "Manage host-side device interconnection: `enable`/`disable` interconnection, `rename` host or device, open Add Device dialog / create `invite`, or propose `remove` via user confirmation card.",
        parameters: obj({
          action: oneOf(["enable", "disable", "rename", "invite", "remove"]),
          device_id: opt(str({ description: "Target device ID for `rename` or `remove` (pass `'local'` to rename the Hub host)." })),
          name: opt(str({ description: "New device or host display name." })),
          hub_url: opt(str({ description: "Reachable Hub URL from `kulo_settings_read(section='machines')` `hubUrls` when creating an invitation." })),
        }),
        execute: async (args, api) => {
          if (args.action === "remove") {
            const deviceId = args.device_id?.trim();
            const current = await host().readDevices();
            const primaryId = "primaryNodeId" in current ? current.primaryNodeId : undefined;
            if (!deviceId || deviceId === "local" || (primaryId && deviceId === primaryId)) {
              throw new Error("请指定要移除的已连接设备 ID（不能移除主机）。");
            }
            const target = "devices" in current ? current.devices.find((item) => item.id === deviceId) : undefined;
            const action = await host().proposeDeviceOperation({
              commandId: api.callId,
              title: `移除设备 ${target?.name ?? deviceId}`,
              description: "这台设备的执行连接和界面访问将被撤销。",
              changes: [`移除设备：${target?.name ?? deviceId} (${deviceId})`],
              operation: { kind: "device-remove", deviceId },
            });
            return jsonResult({ action });
          }
          if (args.action === "invite" && !args.hub_url?.trim()) {
            const action = await host().openDeviceDialog("add-device", api.callId);
            return jsonResult({ action, note: "已在页面打开添加设备弹窗。" });
          }
          return jsonResult(await host().applyImmediateDeviceChange(api.callId, async (controller, clientId) => {
            if (args.action === "enable") {
              const current = await host().readDevices();
              if (!("unavailable" in current) && current.role === "joined" && current.enabled) {
                return { title: "设备互联已开启", changes: [`主机「${current.hubName}」设备互联已开启`], result: current };
              }
              const view = await controller.setEnabled(true, false, clientId);
              return { title: "开启设备互联", changes: ["设备互联：关闭 → 开启"], result: view };
            }
            if (args.action === "disable") {
              const current = await host().readDevices();
              if (!("unavailable" in current) && current.role === "joined") {
                throw new Error(`关闭主机「${current.hubName}」的设备互联会立即断开当前设备连接且无法远程恢复；如需断开当前设备请使用 kulo_devices_leave，如需彻底关闭互联请在主机「${current.hubName}」上操作。`);
              }
              try {
                const view = await controller.setEnabled(false, false, clientId);
                return { title: "关闭设备互联", changes: ["设备互联：开启 → 关闭"], result: view };
              } catch (error) {
                if (error && typeof error === "object" && "code" in error && error.code === "remote_tasks_running") {
                  return {
                    title: "关闭设备互联",
                    changes: ["中断正在执行的远程任务并关闭设备互联"],
                    result: { status: "confirmation_required" },
                    pendingOperation: {
                      description: "当前有正在远程设备上执行的任务，确认关闭将中断这些远程任务（已添加设备会保留）。",
                      operation: { kind: "device-disable" },
                    },
                  };
                }
                throw error;
              }
            }
            if (args.action === "rename") {
              const deviceId = args.device_id?.trim() || "local";
              const name = args.name?.trim();
              if (!name) throw new Error("请提供新的设备或主机名称。");
              const view = await controller.rename(deviceId, name, clientId);
              const isHost = deviceId === "local" || deviceId === view.primaryNodeId;
              return { title: `重命名${isHost ? "主机" : "设备"}为 ${name}`, changes: [`名称 → ${name}`], result: view };
            }
            const created = await controller.createInvitation({ hubUrl: args.hub_url?.trim(), name: args.name?.trim() });
            await host().openDeviceDialog("add-device", `${api.callId}:dialog`);
            return {
              title: "已准备设备接入窗口",
              changes: [`主脑地址：${created.hubUrl}`],
              result: { id: created.id, deviceId: created.deviceId, hubUrl: created.hubUrl, expiresAt: created.expiresAt, note: "已在左侧打开添加设备窗口，用户可直接复制接入命令或给 Agent 的指令。" },
            };
          }));
        },
      }),
      defineTool({
        name: "kulo_devices_ssh_add",
        description: "Propose adding a remote device over SSH onto the Hub host using a verified SSH credential from `kulo_connections` (creates a user confirmation card; if no verified SSH credential exists, guide the user to Credentials via `module='connections', intent='add-ssh-credential'`).",
        parameters: obj({
          connection_id: str({ description: "Verified SSH credential ID (`connection-...`) from `kulo_connections`." }),
          name: opt(str({ description: "Optional device display name (defaults to the SSH credential name)." })),
          root_dir: opt(str({ description: "Optional remote workspace directory (default `~/Kulo`)." })),
        }),
        execute: async (args, api) => {
          const current = await host().readDevices();
          if ("unavailable" in current) throw new Error("当前环境不支持设备互联管理。");
          const connectionId = args.connection_id.trim();
          const res = await host().applyImmediateDeviceChange(`${api.callId}:inspect`, async (controller) => {
            const check = controller.inspectSshCredential?.(connectionId);
            if (!check?.eligible || !check.connection) {
              throw new Error(check?.reason ?? "请先在「授权凭据」中添加并验证该 SSH 凭据。");
            }
            const target = check.connection;
            const endpoint = `${target.username ? `${target.username}@` : ""}${target.host ?? ""}:${target.port ?? 22}`;
            const displayName = args.name?.trim() || target.name;
            const hostPrefix = current.role === "joined" ? `通过主机 ${current.hubName} ` : "";
            return {
              title: `${hostPrefix}通过 SSH 凭据接入 ${displayName}`,
              changes: [
                ...(current.role === "joined" ? [`执行主机：${current.hubName}`] : []),
                `SSH 凭据：${target.name}（${endpoint}）`,
                ...(args.root_dir?.trim() ? [`工作目录：${args.root_dir.trim()}`] : []),
              ],
              result: {
                connectionId,
                name: displayName,
                hubName: current.hubName,
                status: "awaiting_user_confirmation",
              },
              pendingOperation: {
                description: `确认后将使用已验证的 SSH 凭据在远端安装并接入主机「${current.hubName}」。`,
                operation: {
                  kind: "device-ssh-add",
                  connectionId,
                  ...(args.name?.trim() ? { name: args.name.trim() } : {}),
                  ...(args.root_dir?.trim() ? { rootDir: args.root_dir.trim() } : {}),
                },
              },
            };
          });
          return jsonResult(res);
        },
      }),
      defineTool({
        name: "kulo_devices_join",
        description: "Join this Kulo client as a peer to an existing Hub host: pass `join_ref` when staged from a pasted invitation to create a confirmation card, or omit `join_ref` to open the Join Existing Host dialog.",
        parameters: obj({
          join_ref: opt(str({ description: "Sealed staging reference (`join_...`) from a pasted invitation—never pass raw invite tokens." })),
        }),
        execute: async (args, api) => {
          if (!args.join_ref?.trim()) {
            const action = await host().openDeviceDialog("join-device", api.callId);
            return jsonResult({ action, note: "已在设备互联页打开「接入现有主机」弹窗，请粘贴主机生成的接入命令。" });
          }
          const staged = host().resolveStagedJoin(args.join_ref.trim());
          const hasTasks = await host().hasRunningLocalTasks();
          const action = await host().proposeDeviceOperation({
            commandId: api.callId,
            title: `接入主机 ${staged.hubUrl}`,
            description: hasTasks
              ? "本机当前有未结束的本地任务。确认接入后将停止本机独立 Hub 服务（本地历史数据保留），并切换为所选主机的从属设备。"
              : "确认后本机将作为从属设备连接至该主机，并停止本机独立 Hub 服务（本地历史数据保留，断开连接后可随时恢复）。",
            changes: [`目标主机：${staged.hubUrl}`, "运行模式：本机独立主机 → 接入远程主机（Peer）"],
            operation: { kind: "device-join", hubUrl: staged.hubUrl, joinRef: args.join_ref.trim(), force: hasTasks },
            clientOperation: "join-device",
            autoNavigateMachines: true,
          });
          return jsonResult({ action, status: "awaiting_user_confirmation" });
        },
      }),
      defineTool({
        name: "kulo_devices_leave",
        description: "When `role='joined'`, propose disconnecting from the remote Hub and restoring standalone local Hub mode via a user confirmation card.",
        parameters: obj({}),
        execute: async (_args, api) => {
          const action = await host().proposeDeviceOperation({
            commandId: api.callId,
            title: "断开当前主机并恢复独立运行",
            description: "确认后本客户端将断开与远程主机的连接，并在本机重新启动独立 Hub 服务。",
            changes: ["运行模式：接入远程主机（Peer） → 本机独立主机"],
            operation: { kind: "device-leave" },
            clientOperation: "leave-device",
            autoNavigateMachines: true,
          });
          return jsonResult({ action, status: "awaiting_user_confirmation" });
        },
      }),
    ],
  });
}
