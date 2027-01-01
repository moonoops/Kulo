import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as P from "@kulo/protocol";
import { ensureCachedBinary } from "../archive-source-installer.js";
import { KuloHttpError } from "../core/errors.js";
import { compact, isRecord } from "../core/validation.js";
import {
  fetchMuseVms,
  isValidMuseSdkToken,
  MUSE_SDK_DEFAULT_API_BASE,
  MUSE_SDK_DEFAULT_NOISE_HOST,
  type StoredMuseSdkCredentials,
} from "./muse-link-client.js";
import {
  generateMuseDeviceIdentity,
  MUSE_BLE_CHUNK_STAGGER_MS,
  MUSE_BLE_DEFAULT_ATT_MTU,
  MuseBleSetupController,
  MuseCommunityPairingSession,
  MuseProvisionFailedError,
  type MuseBleProvisionedCredentials,
  type MuseBleTransportPort,
  type MuseDeviceIdentity,
} from "./muse-ble-pairing.js";

const SETUP_WINDOW_MS = 10 * 60_000;
const BLE_SHUTDOWN_DELAY_MS = 1_500;
const HELPER_BUNDLE_ID = "io.kulo.muse-ble-helper";
const HELPER_INFO_PLIST = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0"><dict>',
  `<key>CFBundleIdentifier</key><string>${HELPER_BUNDLE_ID}</string>`,
  "<key>CFBundleName</key><string>Kulo Muse BLE</string>",
  "<key>NSBluetoothAlwaysUsageDescription</key>",
  "<string>Kulo 通过蓝牙与手机 Muse App 完成一次性设备配对，用于向 Meta Muse 发送消息。</string>",
  "</dict></plist>",
].join("");

export interface MuseBleTransportCallbacks {
  onAuthorization?: (state: string) => void;
  onBluetoothState: (state: string) => void;
  onAdvertising: () => void;
  onSubscribed: (mtu: number) => void;
  onWrite: (packet: Buffer) => void;
  onDisconnected: () => void;
  onError: (code: string, detail?: string) => void;
  onStopped: (detail?: string) => void;
}

export interface MuseBleRunningTransport extends MuseBleTransportPort {
  stopAdvertising: () => void;
  stop: () => void;
}

export type MuseBleTransportFactory = (
  input: {
    bleName: string;
    advertisementMode: P.MuseBleAdvertisementMode;
  },
  callbacks: MuseBleTransportCallbacks,
) => Promise<MuseBleRunningTransport>;

export interface MuseBlePairingManagerOptions {
  stateDir?: string;
  binaryPath?: string;
  hostName?: string;
  pairingSource?: P.MuseBlePairingSource;
  baseFetch?: typeof fetch;
  allowPrivateNetwork?: boolean;
  redact: (text: string) => string;
  now?: () => number;
  chunkStaggerMs?: number;
  setupWindowMs?: number;
  shutdownDelayMs?: number;
  createTransport?: MuseBleTransportFactory;
  getAccount: (accountId: string) => Promise<{
    accountId: string;
    agentKind: P.PersonalExternalAgentKind;
    enabled: boolean;
  } | undefined>;
  getExistingCredentials: (accountId: string) => Promise<StoredMuseSdkCredentials | undefined>;
  commitPairing: (accountId: string, input: { pairingJson: string; sdkToken?: string }) => Promise<void>;
  onStatusChanged?: (accountId: string) => void;
}

const MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;
const SUFFIX_RE = /^[0-9a-f]{6}$/;
const SHORT_BLE_NAME_RE = /^MG-[0-9A-F]{4}$/;

function resolveDisplayHostName(override?: string): string | undefined {
  const raw = (override ?? os.hostname()).trim().replace(/\.local$/i, "");
  return raw || undefined;
}

function parsePersistedIdentity(raw: unknown): MuseDeviceIdentity | undefined {
  if (!isRecord(raw)) return undefined;
  const mac = typeof raw.mac === "string" ? raw.mac.trim().toLowerCase() : "";
  const suffix = typeof raw.suffix === "string" ? raw.suffix.trim().toLowerCase() : "";
  const nodeId = typeof raw.nodeId === "string" ? raw.nodeId.trim() : "";
  const deviceId = typeof raw.deviceId === "string" ? raw.deviceId.trim().toLowerCase() : "";
  if (!MAC_RE.test(mac) || !SUFFIX_RE.test(suffix) || nodeId !== `gadget-${suffix}` || deviceId !== `hatch-link:${mac}`) {
    return undefined;
  }
  const rawBle = typeof raw.bleName === "string" ? raw.bleName.trim() : "";
  const bleName = SHORT_BLE_NAME_RE.test(rawBle) ? rawBle : `MG-${suffix.slice(-4).toUpperCase()}`;
  return { mac, suffix, nodeId, deviceId, bleName };
}

function runCommand(command: string, args: readonly string[], timeoutMs = 60_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"], env: { PATH: "/usr/bin:/bin" } });
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref?.();
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `${command} exited with code ${code}`));
    });
  });
}

function bluetoothErrorMessage(state: string, hostName?: string): string {
  const hostPrefix = hostName ? `「${hostName}」` : "";
  switch (state) {
    case "powered_off":
      return `${hostPrefix || "Mac "}蓝牙未开启，请先在系统设置中打开蓝牙后重试。`;
    case "unauthorized":
      return hostName
        ? `未授予蓝牙权限，请在「${hostName}」的「系统设置 → 隐私与安全性 → 蓝牙」中允许 Kulo 使用蓝牙后重试。`
        : "未授予蓝牙权限，请在「系统设置 → 隐私与安全性 → 蓝牙」中允许 Kulo 使用蓝牙后重试。";
    case "unsupported":
      return `${hostPrefix || "当前 Mac "}硬件不支持低功耗蓝牙（BLE）外设广播。`;
    default:
      return `${hostPrefix}蓝牙不可用（${state}），请检查本机蓝牙状态后重试。`;
  }
}

function transportErrorMessage(code: string, detail?: string): string {
  switch (code) {
    case "service_failed":
      return `蓝牙 GATT 服务注册失败${detail ? `：${detail}` : ""}。`;
    case "advertising_failed":
      return `蓝牙广播启动失败${detail ? `：${detail}` : ""}。`;
    case "second_central_rejected":
      return "检测到另一台设备尝试连接，请只用一台手机的 Muse App 配对。";
    default:
      return `蓝牙配对异常（${code}）${detail ? `：${detail}` : ""}`;
  }
}

class ActiveBleSession {
  state: P.MuseBlePairingState = "starting";
  bluetoothState?: string;
  error?: string;
  provisionError?: string;
  transport?: MuseBleRunningTransport;
  windowTimer?: ReturnType<typeof setTimeout>;
  shutdownTimer?: ReturnType<typeof setTimeout>;
  closed = false;

  constructor(
    readonly accountId: string,
    readonly identity: MuseDeviceIdentity,
    readonly advertisementMode: P.MuseBleAdvertisementMode,
    readonly expiresAt: number,
  ) {}
}

export class MuseBlePairingManager {
  readonly #o: MuseBlePairingManagerOptions;
  #active: ActiveBleSession | null = null;
  #lastByAccount = new Map<string, P.MuseBlePairingStatus>();
  #identities = new Map<string, MuseDeviceIdentity>();
  #identitiesLoaded = false;
  #helperPromise?: Promise<string>;

  constructor(options: MuseBlePairingManagerOptions) {
    this.#o = options;
  }

  #now(): number { return this.#o.now ? this.#o.now() : Date.now(); }
  #hostName(): string | undefined { return resolveDisplayHostName(this.#o.hostName); }
  #pairingSource(): P.MuseBlePairingSource { return this.#o.pairingSource ?? "hub"; }

  #identityStorePath(): string | undefined {
    if (!this.#o.stateDir) return undefined;
    return path.join(this.#o.stateDir, ".secure", "muse-ble", "identities.json");
  }

  #loadPersistedIdentities(): void {
    if (this.#identitiesLoaded) return;
    this.#identitiesLoaded = true;
    const filePath = this.#identityStorePath();
    if (!filePath || !fs.existsSync(filePath)) return;
    try {
      const st = fs.lstatSync(filePath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024) return;
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (!isRecord(parsed)) return;
      for (const [accountId, val] of Object.entries(parsed)) {
        const identity = parsePersistedIdentity(val);
        if (identity) this.#identities.set(accountId, identity);
      }
    } catch {
      // Ignore corrupt cache and generate fresh identity on demand.
    }
  }

  #savePersistedIdentities(): void {
    const filePath = this.#identityStorePath();
    if (!filePath) return;
    const dir = path.dirname(filePath);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const dirSt = fs.lstatSync(dir);
      if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) return;
      if (fs.existsSync(filePath)) {
        const existingSt = fs.lstatSync(filePath);
        if (existingSt.isSymbolicLink() || !existingSt.isFile()) return;
      }
      const payload = JSON.stringify(Object.fromEntries(this.#identities.entries()), null, 2);
      const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, payload, { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch {
      // Keep in-memory identity if disk persistence is unavailable.
    }
  }

  #getOrCreateIdentity(accountId: string): MuseDeviceIdentity {
    this.#loadPersistedIdentities();
    const existing = this.#identities.get(accountId);
    if (existing) return existing;
    const created = generateMuseDeviceIdentity();
    this.#identities.set(accountId, created);
    this.#savePersistedIdentities();
    return created;
  }

  clearIdentity(accountId: string): void {
    this.#loadPersistedIdentities();
    if (this.#identities.delete(accountId)) {
      this.#savePersistedIdentities();
    }
  }

  isSupported(): { supported: boolean; reason?: string } {
    if (this.#o.createTransport) return { supported: true };
    if (process.platform !== "darwin") {
      return {
        supported: false,
        reason: "一键蓝牙配对仅支持运行在 macOS 上的 Kulo；其他系统可在下方「高级」手动导入 pairing.json。",
      };
    }
    return { supported: true };
  }

  getStatus(accountId: string): P.MuseBlePairingStatus {
    const cap = this.isSupported();
    if (this.#active && this.#active.accountId === accountId) {
      return this.#snapshotSession(this.#active, cap);
    }
    const prev = this.#lastByAccount.get(accountId);
    if (prev) {
      return compact({
        ...prev,
        supported: cap.supported,
        unsupportedReason: cap.reason,
        hostName: this.#hostName(),
        pairingSource: this.#pairingSource(),
      });
    }
    return compact({
      accountId,
      supported: cap.supported,
      unsupportedReason: cap.reason,
      state: "idle" as const,
      hostName: this.#hostName(),
      pairingSource: this.#pairingSource(),
    });
  }

  async startPairing(
    accountId: string,
    opts: { sdkToken?: string; advertisementMode?: P.MuseBleAdvertisementMode } = {},
  ): Promise<P.MuseBlePairingStatus> {
    const cap = this.isSupported();
    if (!cap.supported) {
      throw new KuloHttpError(400, "muse_ble_unsupported", cap.reason ?? "当前主机不支持蓝牙一键配对。");
    }
    const account = await this.#o.getAccount(accountId);
    if (!account) throw new KuloHttpError(404, "bridge_account_not_found", "未找到该个人助理。");
    if (account.agentKind !== "muse") {
      throw new KuloHttpError(400, "invalid_muse_sdk_config", "仅 Meta Muse 支持蓝牙配对。");
    }

    const existing = await this.#o.getExistingCredentials(accountId);
    const inputToken = opts.sdkToken?.trim() || "";
    if (inputToken && !isValidMuseSdkToken(inputToken) && !this.#o.allowPrivateNetwork) {
      throw new KuloHttpError(400, "invalid_muse_sdk_config", "SDK Token 格式无效（应为 gadgets.muse.ai 签发的 mgst_...）。");
    }
    const effectiveSdkToken = inputToken || existing?.sdkToken;
    const advertisementMode: P.MuseBleAdvertisementMode = opts.advertisementMode === "name-only"
      ? "name-only"
      : "name-and-service";

    this.#stopActiveSession();

    const identity = this.#getOrCreateIdentity(accountId);
    const windowMs = this.#o.setupWindowMs ?? SETUP_WINDOW_MS;
    const session = new ActiveBleSession(accountId, identity, advertisementMode, this.#now() + windowMs);
    this.#active = session;
    this.#lastByAccount.delete(accountId);

    const pairing = new MuseCommunityPairingSession({
      nodeId: identity.nodeId,
      deviceId: identity.deviceId,
      mac: identity.mac,
      firmwareVersion: "0.2.0",
      sdkToken: effectiveSdkToken,
      now: () => this.#now(),
    });

    let controller: MuseBleSetupController | null = null;
    const callbacks: MuseBleTransportCallbacks = {
      onAuthorization: (authState) => {
        if (session.closed) return;
        if (authState === "not_determined") {
          session.bluetoothState = "not_determined";
          if (session.state === "starting") {
            session.state = "awaiting_permission";
            this.#notify(session);
          }
        } else if (authState === "denied" || authState === "restricted") {
          session.bluetoothState = "unauthorized";
          this.#failSession(session, bluetoothErrorMessage("unauthorized", this.#hostName()));
        }
      },
      onBluetoothState: (btState) => {
        if (session.closed) return;
        session.bluetoothState = btState;
        if (btState === "powered_on") {
          if (session.state === "awaiting_permission") {
            session.state = "starting";
            this.#notify(session);
          }
        } else if (btState === "powered_off" || btState === "unauthorized" || btState === "unsupported") {
          this.#failSession(session, bluetoothErrorMessage(btState, this.#hostName()));
        }
      },
      onAdvertising: () => {
        if (session.closed) return;
        if (session.state === "starting" || session.state === "awaiting_permission" || session.state === "connected") {
          session.state = "advertising";
          this.#notify(session);
        }
      },
      onSubscribed: () => {
        if (session.closed) return;
        if (session.state === "advertising" || session.state === "starting" || session.state === "awaiting_permission") {
          session.state = "connected";
          this.#notify(session);
        }
      },
      onWrite: (packet) => {
        if (session.closed) return;
        controller?.onWrite(packet);
      },
      onDisconnected: () => {
        if (session.closed) return;
        controller?.onDisconnect();
        if (session.state !== "paired" && session.state !== "error") {
          session.state = "advertising";
          this.#notify(session);
        }
      },
      onError: (code, detail) => {
        if (session.closed) return;
        if (code === "second_central_rejected") return;
        this.#failSession(session, transportErrorMessage(code, detail));
      },
      onStopped: (detail) => {
        if (session.closed) return;
        if (session.state !== "paired" && session.state !== "error") {
          const cleanDetail = detail ? this.#o.redact(detail).trim() : "";
          const fallback = cleanDetail
            ? `蓝牙配对进程已意外退出（${cleanDetail}），请重试。`
            : "蓝牙配对进程已意外退出，请重试。";
          this.#failSession(session, session.provisionError || fallback);
        }
      },
    };

    let transport: MuseBleRunningTransport;
    try {
      transport = this.#o.createTransport
        ? await this.#o.createTransport({ bleName: identity.bleName, advertisementMode }, callbacks)
        : await this.#spawnMacTransport({ bleName: identity.bleName, advertisementMode }, callbacks);
    } catch (err) {
      const msg = this.#o.redact(err instanceof Error ? err.message : String(err)) || "无法启动本机蓝牙配对服务。";
      this.#failSession(session, msg);
      throw new KuloHttpError(500, "muse_ble_start_failed", msg);
    }

    if (session.closed) {
      transport.stop();
      return this.getStatus(accountId);
    }

    session.transport = transport;
    controller = new MuseBleSetupController({
      pairing,
      identity,
      version: "0.2.0",
      transport,
      allowPrivateNetwork: this.#o.allowPrivateNetwork,
      onStage: (stage) => {
        if (session.closed) return;
        session.state = stage;
        this.#notify(session);
      },
      onProvision: async (creds, isStillValid) => {
        await this.#verifyAndCommit(session, creds, effectiveSdkToken, isStillValid);
      },
      onError: (status) => {
        if (session.closed || session.state === "paired" || session.state === "error") return;
        const message = session.provisionError || (
          status === "error_pairing_decrypt"
            ? "蓝牙加密握手校验失败，请重试。"
            : status === "auth_failed"
              ? "Muse 账号凭据校验失败，请确认 SDK Token 有效后重试。"
              : `蓝牙配对失败（${status}），请重试。`
        );
        this.#failSessionDeferred(session, message, Math.min(this.#o.shutdownDelayMs ?? BLE_SHUTDOWN_DELAY_MS, 500));
      },
      onComplete: () => {
        if (session.closed) return;
        session.state = "paired";
        session.error = undefined;
        if (session.windowTimer) { clearTimeout(session.windowTimer); session.windowTimer = undefined; }
        this.#lastByAccount.set(accountId, this.#snapshotSession(session, cap));
        this.#notify(session);
        const delayMs = this.#o.shutdownDelayMs ?? BLE_SHUTDOWN_DELAY_MS;
        session.shutdownTimer = setTimeout(() => {
          session.closed = true;
          session.transport?.stop();
          if (this.#active === session) this.#active = null;
        }, delayMs);
        session.shutdownTimer.unref?.();
      },
    });

    session.windowTimer = setTimeout(() => {
      if (session.closed || session.state === "paired") return;
      this.#failSession(session, "蓝牙配对已超时（10 分钟），请重新开始配对。");
    }, windowMs);
    session.windowTimer.unref?.();

    return this.#snapshotSession(session, cap);
  }

  stopPairing(accountId: string): P.MuseBlePairingStatus {
    if (this.#active?.accountId === accountId) {
      this.#stopActiveSession();
    }
    this.#lastByAccount.delete(accountId);
    return this.getStatus(accountId);
  }

  close(): void {
    this.#stopActiveSession();
    this.#lastByAccount.clear();
  }

  async #verifyAndCommit(
    session: ActiveBleSession,
    creds: MuseBleProvisionedCredentials,
    sdkToken: string | undefined,
    isStillValid: () => boolean,
  ): Promise<void> {
    const apiUrlV2 = creds.apiUrlV2 || MUSE_SDK_DEFAULT_API_BASE;
    const noiseHost = creds.noiseHost || MUSE_SDK_DEFAULT_NOISE_HOST;
    const probeCreds: StoredMuseSdkCredentials = compact({
      accessToken: creds.accessToken,
      refreshToken: creds.refreshToken,
      nodeId: session.identity.nodeId,
      apiUrlV2,
      noiseHost,
      preferredVmId: creds.preferredVmId,
      sdkToken,
    });
    const vmRes = await fetchMuseVms(probeCreds, this.#o.baseFetch, this.#o.allowPrivateNetwork, this.#o.redact);
    if (vmRes.status < 200 || vmRes.status >= 300 || vmRes.vms.length === 0) {
      session.provisionError = "Muse 账号凭据校验失败，请确认 SDK Token 有效后重试。";
      throw new MuseProvisionFailedError("auth_failed");
    }
    if (!isStillValid() || session.closed) {
      session.provisionError = "配对会话已失效，请重新开始蓝牙配对。";
      throw new MuseProvisionFailedError("error_storage");
    }
    const pairingRecord: Record<string, unknown> = compact({
      access_token: creds.accessToken,
      refresh_token: creds.refreshToken,
      token_type: "device",
      username: creds.username || undefined,
      api_url: creds.apiUrl || undefined,
      api_url_v2: apiUrlV2,
      noise_host: noiseHost,
      node_id: session.identity.nodeId,
      preferred_vm_id: creds.preferredVmId,
      access_token_saved_at: Math.floor(this.#now() / 1000),
    });
    try {
      await this.#o.commitPairing(session.accountId, {
        pairingJson: JSON.stringify(pairingRecord),
        ...(sdkToken ? { sdkToken } : {}),
      });
    } catch (err) {
      const detail = err instanceof Error ? this.#o.redact(err.message).trim() : "";
      session.provisionError = detail
        ? `已收到配对凭据，但保存到 Kulo 失败：${detail}`
        : "已收到配对凭据，但保存到 Kulo 失败，请重试。";
      throw new MuseProvisionFailedError("error_storage");
    }
  }

  #failSession(session: ActiveBleSession, message: string): void {
    session.state = "error";
    session.error = message;
    session.closed = true;
    if (session.windowTimer) { clearTimeout(session.windowTimer); session.windowTimer = undefined; }
    if (session.shutdownTimer) { clearTimeout(session.shutdownTimer); session.shutdownTimer = undefined; }
    session.transport?.stop();
    const snap = this.#snapshotSession(session, this.isSupported());
    this.#lastByAccount.set(session.accountId, snap);
    if (this.#active === session) this.#active = null;
    this.#notify(session);
  }

  #failSessionDeferred(session: ActiveBleSession, message: string, delayMs: number): void {
    session.state = "error";
    session.error = message;
    if (session.windowTimer) { clearTimeout(session.windowTimer); session.windowTimer = undefined; }
    const snap = this.#snapshotSession(session, this.isSupported());
    this.#lastByAccount.set(session.accountId, snap);
    this.#notify(session);
    session.shutdownTimer = setTimeout(() => {
      session.closed = true;
      session.transport?.stop();
      if (this.#active === session) this.#active = null;
    }, Math.max(0, delayMs));
    session.shutdownTimer.unref?.();
  }

  #stopActiveSession(): void {
    const cur = this.#active;
    if (!cur) return;
    cur.closed = true;
    if (cur.windowTimer) { clearTimeout(cur.windowTimer); cur.windowTimer = undefined; }
    if (cur.shutdownTimer) { clearTimeout(cur.shutdownTimer); cur.shutdownTimer = undefined; }
    cur.transport?.stop();
    this.#active = null;
  }

  #notify(session: ActiveBleSession): void {
    this.#o.onStatusChanged?.(session.accountId);
  }

  #snapshotSession(session: ActiveBleSession, cap: { supported: boolean; reason?: string }): P.MuseBlePairingStatus {
    return compact({
      accountId: session.accountId,
      supported: cap.supported,
      unsupportedReason: cap.reason,
      state: session.state,
      bluetoothState: session.bluetoothState,
      bleName: session.identity.bleName,
      nodeId: session.identity.nodeId,
      hostName: this.#hostName(),
      pairingSource: this.#pairingSource(),
      advertisementMode: session.advertisementMode,
      expiresAt: session.expiresAt,
      error: session.error,
    });
  }

  async #ensureHelperBinary(): Promise<string> {
    if (this.#o.binaryPath) return this.#o.binaryPath;
    const bundled = fileURLToPath(new URL("../kulo-muse-ble", import.meta.url));
    const sourcePath = fileURLToPath(new URL("../../native/kulo-muse-ble.swift", import.meta.url));
    const cacheDir = path.join(this.#o.stateDir || path.join(os.tmpdir(), "kulo-muse-ble"), ".secure", "muse-ble");
    return this.#helperPromise ??= ensureCachedBinary({
      dir: cacheDir,
      prefix: "kulo-muse-ble",
      bundledPath: bundled,
      digestParts: [fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath) : "", process.arch, HELPER_INFO_PLIST],
      mode: 0o500,
      build: async (tmpPath) => {
        if (!fs.existsSync(sourcePath)) {
          throw new Error("缺少内置蓝牙配对组件源码（kulo-muse-ble.swift）。");
        }
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "kulo-muse-ble-build-"));
        try {
          const plistPath = path.join(scratch, "Info.plist");
          fs.writeFileSync(plistPath, HELPER_INFO_PLIST, { mode: 0o600 });
          await runCommand("/usr/bin/swiftc", [
            "-O",
            "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx13.0`,
            sourcePath,
            "-framework", "AppKit",
            "-framework", "CoreBluetooth",
            "-framework", "Foundation",
            "-Xlinker", "-sectcreate",
            "-Xlinker", "__TEXT",
            "-Xlinker", "__info_plist",
            "-Xlinker", plistPath,
            "-o", tmpPath,
          ]);
          await runCommand("/usr/bin/codesign", [
            "--force", "--sign", "-", "--identifier", HELPER_BUNDLE_ID, tmpPath,
          ]);
        } finally {
          fs.rmSync(scratch, { recursive: true, force: true });
        }
      },
      onFail: () => {
        throw new KuloHttpError(500, "muse_ble_helper_unavailable", "macOS 蓝牙配对辅助程序构建失败，请确认本机已安装 Xcode Command Line Tools。");
      },
    }).catch((err) => {
      this.#helperPromise = undefined;
      throw err;
    });
  }

  async #spawnMacTransport(
    input: { bleName: string; advertisementMode: P.MuseBleAdvertisementMode },
    callbacks: MuseBleTransportCallbacks,
  ): Promise<MuseBleRunningTransport> {
    const helper = await this.#ensureHelperBinary();
    const child: ChildProcess = spawn(helper, [input.bleName, input.advertisementMode], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let currentMtu = MUSE_BLE_DEFAULT_ATT_MTU;
    let closed = false;
    let lineBuf = "";
    let stderrTail = "";
    const staggerMs = this.#o.chunkStaggerMs ?? MUSE_BLE_CHUNK_STAGGER_MS;

    child.stdin?.on("error", () => { closed = true; });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2048);
    });

    const sendCmd = (record: Record<string, unknown>) => {
      if (closed || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(`${JSON.stringify(record)}\n`);
      } catch {
        closed = true;
      }
    };

    const handleLine = (line: string) => {
      if (!line || line.length > 4096) return;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { return; }
      if (!isRecord(parsed)) return;
      const ev = typeof parsed.event === "string" ? parsed.event : "";
      if (ev === "authorization") {
        if (typeof parsed.state === "string") callbacks.onAuthorization?.(parsed.state);
      } else if (ev === "bluetooth") {
        if (typeof parsed.state === "string") callbacks.onBluetoothState(parsed.state);
      } else if (ev === "advertising") {
        callbacks.onAdvertising();
      } else if (ev === "subscribed") {
        const rawMtu = Number(parsed.mtu);
        currentMtu = Number.isFinite(rawMtu) ? Math.max(23, Math.min(163, Math.trunc(rawMtu))) : MUSE_BLE_DEFAULT_ATT_MTU;
        callbacks.onSubscribed(currentMtu);
      } else if (ev === "write" && typeof parsed.data === "string") {
        callbacks.onWrite(Buffer.from(parsed.data, "base64"));
      } else if (ev === "disconnected") {
        currentMtu = MUSE_BLE_DEFAULT_ATT_MTU;
        callbacks.onDisconnected();
      } else if (ev === "error") {
        callbacks.onError(
          typeof parsed.code === "string" ? parsed.code : "unknown",
          typeof parsed.detail === "string" ? parsed.detail : undefined,
        );
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      let nl = lineBuf.indexOf("\n");
      while (nl >= 0) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        handleLine(line);
        nl = lineBuf.indexOf("\n");
      }
      if (lineBuf.length > 8192) lineBuf = "";
    });

    const formatExitDetail = (codeOrErr?: number | Error | null, signal?: NodeJS.Signals | null): string | undefined => {
      const lastLine = stderrTail
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(-1)[0];
      if (lastLine) return lastLine.slice(0, 200);
      if (codeOrErr instanceof Error && codeOrErr.message) return codeOrErr.message.slice(0, 200);
      if (signal) return `signal ${signal}`;
      if (typeof codeOrErr === "number" && codeOrErr !== 0) return `exit ${codeOrErr}`;
      return undefined;
    };

    const markClosed = (codeOrErr?: number | Error | null, signal?: NodeJS.Signals | null) => {
      if (closed) return;
      closed = true;
      callbacks.onStopped(formatExitDetail(codeOrErr, signal));
    };
    child.once("close", (code, signal) => markClosed(code, signal));
    child.once("error", (err) => markClosed(err));

    const stop = () => {
      if (!closed) {
        sendCmd({ command: "stop" });
        closed = true;
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && !child.killed) {
          try { child.kill("SIGTERM"); } catch { /* ignore */ }
        }
      }, 1_500);
      killTimer.unref?.();
    };

    return {
      mtu: () => currentMtu,
      sendPackets: async (packets) => {
        for (const pkt of packets) {
          if (closed) throw new Error("Bluetooth transport closed");
          sendCmd({ command: "notify", data: pkt.toString("base64") });
          if (staggerMs > 0) await new Promise((r) => setTimeout(r, staggerMs));
        }
      },
      disconnect: (delayMs) => {
        const t = setTimeout(stop, Math.max(0, delayMs));
        t.unref?.();
      },
      stopAdvertising: () => sendCmd({ command: "stop_advertising" }),
      stop,
    };
  }
}
