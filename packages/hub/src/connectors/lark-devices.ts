import { createHash } from "node:crypto";
import type { ConnectorCallRequest, ConnectorCallResult, DeviceConnection, DeviceConnectorCandidate, RawConnectorEvent } from "@kulo/protocol";
import { asRecord } from "../core/validation.js";
import { parseLarkAuthStatus, SAFE_PROFILE_RE, type LarkExecResult } from "./lark-cli-parsers.js";
import type { LarkExecRunner, LarkIngestResult, LarkPersistedConfig, LarkSyncCursorStore } from "./lark-connector.js";

export interface LarkDeviceHost {
  list(): DeviceConnection[];
  localDeviceId(): string | undefined;
  sessionFor?(deviceId: string): string | undefined;
  name(deviceId: string): string | undefined;
  register(input: Omit<DeviceConnection, "id" | "revision"> & { deviceName?: string }): Promise<{ id: string }>;
  config(): Promise<LarkPersistedConfig>;
  invoke(deviceId: string, request: ConnectorCallRequest, timeoutMs: number, signal?: AbortSignal): Promise<ConnectorCallResult>;
  ingest(deviceId: string, suffix: string, events: RawConnectorEvent[]): Promise<LarkIngestResult>;
}
const digest = (items: string[]) => createHash("sha256").update(JSON.stringify(items)).digest("hex");
const failure = (code: string, stderr: string): LarkExecResult => ({ ok: false, code, stderr, stdout: "" });
const revoked = () => failure("connection_changed", "飞书连接已变更，请重新选择账号。");
const validResult = (result: ConnectorCallResult): LarkExecResult => {
  const raw = asRecord(result.data);
  if (result.ok && raw && typeof raw.ok === "boolean" && typeof raw.stdout === "string" && typeof raw.stderr === "string") {
    return { ok: raw.ok, stdout: raw.stdout, stderr: raw.stderr,
      code: typeof raw.code === "string" ? raw.code : undefined, exitCode: typeof raw.exitCode === "number" ? raw.exitCode : undefined };
  }
  const code = result.code || "invalid_result";
  if (code === "env_offline" || code === "env_unavailable") return failure(code, "飞书所在设备离线。");
  if (code === "connectors_unsupported") return failure(code, "请更新飞书所在设备上的 Kulo。");
  if (code === "account_changed" || code === "auth_required") return failure(code, "飞书个人账号已变化或登录过期，请重新连接。");
  return failure(code, "飞书所在设备未能完成操作。");
};

/** The Hub only sees connection IDs as profiles. Only the selected execution
 * device receives the actual CLI profile name and expected identity. */
export class LarkDeviceRouter {
  constructor(private readonly host: LarkDeviceHost) {}
  list() { return this.host.list().filter((r) => r.driverId === "lark-cli" && SAFE_PROFILE_RE.test(r.id)); }
  get(profile: string) { return this.list().find((r) => r.id === profile); }
  #sessionFor(id: string) { return this.host.sessionFor ? this.host.sessionFor(id) : id; }
  epoch(profile: string) {
    const binding = this.get(profile);
    if (!binding) return;
    const session = this.#sessionFor(binding.deviceId);
    if (session) return digest([session, binding.deviceId, binding.id, String(binding.revision), binding.accountFingerprint]);
  }
  cacheKey() { return JSON.stringify(this.list().map((b) => [b.id, b.revision, this.#sessionFor(b.deviceId), this.host.name(b.deviceId)])); }
  label(binding: DeviceConnection) {
    const account = binding.remark || binding.accountLabel || binding.profile;
    return [account, this.host.name(binding.deviceId)].filter(Boolean).join(" · ");
  }
  async current(binding: DeviceConnection) {
    const config = await this.host.config(), live = this.get(binding.id);
    return config.enabled && config.selectedProfiles.includes(binding.id) && live?.revision === binding.revision &&
      live.deviceId === binding.deviceId && live.profile === binding.profile && live.accountFingerprint === binding.accountFingerprint;
  }
  readonly runner: LarkExecRunner = async (_exe, args, timeoutMs, signal) => {
    signal?.throwIfAborted();
    if (args.length === 2 && args[0] === "profile" && args[1] === "list") {
      return { ok: true, stdout: JSON.stringify(this.list().map((r) => r.id)), stderr: "" };
    }
    const binding = args[0] === "--profile" && args[1] ? this.get(args[1]) : undefined;
    if (!binding) return revoked();
    const epoch = this.epoch(binding.id);
    if (!epoch) return failure("env_offline", "飞书所在设备离线。");
    const command = args.slice(2), status = command[0] === "auth";
    if ((!status && !await this.current(binding)) || this.epoch(binding.id) !== epoch) return revoked();
    const result = await this.host.invoke(binding.deviceId, {
      driverId: "lark-cli", action: "invoke", profile: binding.profile, accountFingerprint: binding.accountFingerprint, args: command, timeoutMs,
    }, timeoutMs + 10_000, signal);
    signal?.throwIfAborted();
    if ((!status && !await this.current(binding)) || this.epoch(binding.id) !== epoch) {
      return failure("result_unverified", "飞书连接在操作中已变更，结果未确认。");
    }
    const response = validResult(result);
    if (status && response.ok) {
      const auth = parseLarkAuthStatus(response, binding.id, (s) => s);
      if (!auth.appId || !auth.openId || digest([auth.appId, auth.openId]) !== binding.accountFingerprint) return revoked();
    }
    return response;
  };
  async ingest(profile: string, events: RawConnectorEvent[], epoch?: string) {
    const binding = this.get(profile);
    if (!binding || !epoch || !await this.current(binding) || this.epoch(profile) !== epoch || events.some((ev) => ev.appId !== "lark:" + profile)) throw new Error("飞书来源已失效。");
    const label = this.label(binding);
    return this.host.ingest(binding.deviceId, "lark-account:" + binding.accountFingerprint,
      events.map((ev) => ({ ...ev, appLabel: label ? "飞书 · " + label : "飞书" })));
  }

  async migrate(previous: LarkPersistedConfig, cursors: LarkSyncCursorStore): Promise<LarkPersistedConfig> {
    if (!previous.enabled) return previous;
    const selected = previous.selectedProfiles;
    const known = selected.filter((id) => this.get(id));
    if (known.length) return known.length === selected.length ? previous : { enabled: true, selectedProfiles: known };
    const paused = { enabled: false, selectedProfiles: [...selected] };
    // Never auto-add a newly logged in identity from an old "all profiles" setting.
    const profile = selected.length === 1 && selected[0];
    if (!profile || !SAFE_PROFILE_RE.test(profile) || profile.startsWith("connection-")) return paused;
    const deviceId = this.host.localDeviceId();
    const session = deviceId && this.#sessionFor(deviceId);
    if (!deviceId || !session) return paused;
    const discovered = await this.host.invoke(deviceId, { driverId: "device", action: "discover", driverIds: ["lark-cli"] }, 9_000);
    if (!discovered.ok || !Array.isArray(discovered.data)) return paused;
    const candidate = (discovered.data as DeviceConnectorCandidate[]).find((r) => r?.driverId === "lark-cli" && r.profile === profile && r.ready);
    const accountFingerprint = candidate?.accountFingerprint;
    if (!accountFingerprint || !/^[a-f0-9]{64}$/.test(accountFingerprint)) return paused;
    const auth = parseLarkAuthStatus(validResult(await this.host.invoke(deviceId, {
      driverId: "lark-cli", action: "invoke", profile, accountFingerprint, args: ["auth", "status", "--json"], timeoutMs: 6_000,
    }, 8_000)), profile, (s) => s);
    if (!auth.view.ready || !auth.appId || !auth.openId || digest([auth.appId, auth.openId]) !== accountFingerprint) return paused;
    const key = auth.appId + ":" + auth.openId;
    const channels = await Promise.all([cursors.get(key, "im"), cursors.get(key, "calendar")]);
    if (!channels.some((c) => c?.accountKey === key)) return paused;
    const live = await this.host.config();
    if (!live.enabled || live.selectedProfiles.length !== 1 || live.selectedProfiles[0] !== profile) return live;
    if (deviceId !== this.host.localDeviceId() || this.#sessionFor(deviceId) !== session) return paused;
    const existing = this.list().find((r) => r.deviceId === deviceId && (r.profile === profile || r.accountFingerprint === accountFingerprint));
    if (existing && (existing.profile !== profile || existing.accountFingerprint !== accountFingerprint)) return paused;
    const { id } = existing ?? await this.host.register({ driverId: "lark-cli", deviceId, deviceName: this.host.name(deviceId),
      profile, accountFingerprint, accountLabel: candidate.accountLabel, allAgentsAvailable: false });
    for (const cursor of channels) {
      if (cursor && !await cursors.get(id + ":" + key, cursor.channel)) await cursors.save({ ...cursor, accountKey: id + ":" + key });
    }
    return { enabled: true, selectedProfiles: [id] };
  }
}
