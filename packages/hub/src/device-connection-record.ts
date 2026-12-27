import { randomUUID } from "node:crypto";
import {
  DEVICE_CONNECTION_DRIVERS, type ConnectionRecordView, type ConnectionUseOperation, type ConnectionUseResult,
  type DeviceConnection, type DeviceConnectionDriver,
} from "@kulo/protocol";
import { raiseHttp } from "./capability-helpers.js";
import type { ConnectionHostScan, SshOrHttpTestOutcome } from "./connection-execution.js";
import type { StoredConnection } from "./connection-fields.js";
import { compact } from "./core/validation.js";
import { textField } from "./mcp-presets.js";

export type VerifiedDeviceInput = Omit<DeviceConnection, "id" | "revision"> & {
  deviceName?: string; deviceStatus?: ConnectionRecordView["deviceStatus"];
};
export interface DeviceConnectionHost {
  clusterChanged(): void;
  decorate(record: StoredConnection, view: ConnectionRecordView, pausedOwner?: string): ConnectionRecordView;
  verify(record: DeviceConnection, signal: AbortSignal): Promise<ConnectionRecordView["deviceStatus"]>;
  execute(record: DeviceConnection, operation: ConnectionUseOperation, options: {
    readOnly?: boolean; signal: AbortSignal; assertGrant: () => void;
    onOutwardAction?: (label: string) => void | Promise<void>;
  }): Promise<ConnectionUseResult>;
  assertSshDevice?(deviceId: string): void;
  testSsh?(record: StoredConnection, options: { rescan?: boolean; signal?: AbortSignal }): Promise<SshOrHttpTestOutcome>;
  trustSsh?(record: StoredConnection, scan: ConnectionHostScan, signal?: AbortSignal): Promise<void>;
  clearSshTrust?(record: StoredConnection): Promise<void>;
  executeSsh?(record: StoredConnection, operation: Extract<ConnectionUseOperation, { kind: "ssh" }>, options: { signal: AbortSignal; assertGrant: () => void }): Promise<ConnectionUseResult>;
}
const drivers: Record<DeviceConnectionDriver, [string, ConnectionRecordView["transport"], string?]> = {
  gh: ["GitHub", "cli", "list_issues(owner,repo,state?,limit?)、read_issue(owner,repo,issue_number)"],
  "lark-cli": ["飞书", "cli", "lark_chats、lark_read(chatId)、lark_search(query)"],
  "spark-mail": ["Spark Mail", "cli", "spark_emails、spark_thread(threadId)、spark_search(query)、spark_events"],
  "macos-notifications": ["macOS 通知中心", "native"],
  messages: ["信息", "native", "messages.list、messages.read(chatId)、messages.send(to,text)"],
  mail: ["邮件", "native", "mail.list、mail.read(messageId)、mail.draft、mail.send"],
  "home-assistant": ["米家 / Home Assistant", "api"], "apple-health": ["Apple 健康", "sync"],
};
function invalid(): never { return raiseHttp(400, "invalid_connection", "设备连接信息无效，请重新添加。"); }
export function deviceRecord(input: VerifiedDeviceInput, id = "connection-" + randomUUID()): StoredConnection {
  const { driverId, deviceId, profile, accountFingerprint, allAgentsAvailable = false, deviceStatus } = input;
  if (!DEVICE_CONNECTION_DRIVERS.includes(driverId) || !deviceId || textField(deviceId, "设备", 256) !== deviceId ||
    !profile || textField(profile, "账号", 256) !== profile || (driverId === "lark-cli" && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(profile)) ||
    typeof accountFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(accountFingerprint) || typeof allAgentsAvailable !== "boolean" ||
    (deviceStatus !== undefined && !["paused", "needs_auth", "offline", "unsupported"].includes(deviceStatus))) invalid();
  const [name, transport, actions] = drivers[driverId], now = Date.now();
  const instructions = "kind=app，action 可用 status" + (actions ? "、" + actions + "，参数放在 params 中" : "") + "。";
  return compact({
    id, revision: 1, name, kind: "connector" as const, category: "app" as const, driverId, deviceId, deviceStatus,
    accountLabel: textField(input.accountLabel, "账号", 512), deviceName: textField(input.deviceName, "设备", 256),
    profile, accountFingerprint, allAgentsAvailable, remark: textField(input.remark, "备注", 120), transport, instructions,
    status: "verified" as const, hasCredential: false, secretFields: [], createdAt: now, updatedAt: now, source: "form" as const,
  });
}
export function deviceBinding(r: StoredConnection): DeviceConnection {
  if (r.kind !== "connector" || !r.deviceId || !r.driverId || !r.profile || !r.accountFingerprint) invalid();
  return compact({ id: r.id, revision: r.revision, driverId: r.driverId, deviceId: r.deviceId, profile: r.profile,
    accountLabel: r.accountLabel, accountFingerprint: r.accountFingerprint, allAgentsAvailable: r.allAgentsAvailable ?? false, remark: r.remark });
}
export function restoreDeviceRecord(r: StoredConnection): StoredConnection {
  if (r.hasCredential || r.secretFields.length || r.credentialRef || !Number.isSafeInteger(r.createdAt) || !Number.isSafeInteger(r.updatedAt)) invalid();
  const record = deviceRecord({ ...deviceBinding(r), deviceName: r.deviceName, deviceStatus: r.deviceStatus }, r.id);
  return { ...record, revision: r.revision, createdAt: r.createdAt, updatedAt: r.updatedAt };
}
export function deviceView(r: StoredConnection): ConnectionRecordView {
  const { accountFingerprint: _fingerprint, ...view } = restoreDeviceRecord(r);
  return view;
}
