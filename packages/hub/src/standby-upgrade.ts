import { randomUUID } from "node:crypto";
import path from "node:path";
import * as E from "@kulo/env";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { readJsonFile, writeJsonFileAtomic } from "./core/json-store.js";
import * as H from "./device-helpers.js";
import type { DeviceInterconnectionManager } from "./devices.js";
import type { DeviceSshConnector } from "./device-ssh.js";
import type { DeviceUpdateCoordinator } from "./device-updates.js";
import { standbyBundle } from "./standby-launch.js";
import { newProbe, verifyStandbyProbe, type ProbeWindow } from "./standby-probe.js";

interface UpgradeDeps {
  stateDir: string; devices: DeviceInterconnectionManager; env: E.EnvManager;
  updates: Pick<DeviceUpdateCoordinator, "isUpdating" | "standbyRelease">;
  ssh(): Pick<DeviceSshConnector, "launchStandby" | "remove" | "restore"> | undefined;
  routes(): Pick<P.DevicePeerConfig, "hubSpkiSHA256" | "hubEndpoints">;
  ensureDirect?(): Promise<unknown>;
  guardTasks(id: string): Promise<void>;
  boot(): Promise<Parameters<DeviceInterconnectionManager["upgradeSshStandby"]>[3]>;
  activated(legacyLocalNodeId: string): Promise<void>;
  refresh(): void;
  canChange(): boolean;
}
interface RecordState extends P.StandbyUpgradeStatus {
  hubId: string; deviceId: string; requester: string; clientHash: string; controlHash: string;
  arch: string; artifactSha256: string; deadline: number;
  decision: E.StandbyReply["decision"]; restored?: boolean; launched?: boolean; recoveryHash?: string;
}
interface Session {
  row: RecordState; ac: AbortController; timer?: NodeJS.Timeout;
  download?: { hash: string; expires: number }; probe?: ProbeWindow; exchanging?: boolean;
  recovery?: NodeJS.Timeout; recovering?: boolean;
}

const interrupted = "升级已中断，保留原 SSH 接入。请稍后重试。";
const denied = (): never => H.devErr("本次备用主机升级凭据无效或已失效。", 403, "standby_upgrade_denied");
const conflict = (): never => H.devErr("备用主机正在交接，请稍后重试。", 409, "standby_upgrade_busy");
const inactive = (r: RecordState) => r.decision === "rollback" || r.decision === "commit";
const failureLabels: Record<string, string> = {
  supervision: "无法确认设备能在退出登录和重启后保持运行，请检查用户服务与原配对。",
  install: "未能下载或验证正式签名的 Linux 运行包，请检查网络、磁盘和版本。",
  route: "两台设备无法建立独立的直连通道，请检查网络与防火墙。",
  activation: "备用主机未能接手，请检查服务状态和公网中继端口。",
};

// Only digests are journalled here. The previous pairing and the reversible grant
// share a single atomic devices.json replacement. Never infer commit from a timeout.
export class StandbyUpgrades {
  readonly #sessions = new Map<string, Session>();
  readonly #file: string;
  #closed = false;
  constructor(private readonly o: UpgradeDeps) {
    this.#file = path.join(o.stateDir, "standby-upgrades.json");
    const rows = readJsonFile<RecordState[]>(this.#file, { noFollow: true }) ?? [];
    for (const r of rows) {
      if (r.hubId !== o.devices.hubId || !o.devices.getDeviceRecord(r.deviceId) || !H.NODE_ID_RE.test(r.operationId)) continue;
      // A restart never re-authorizes an uncommitted download, probe or cutover.
      const s: Session = { row: r, ac: new AbortController() };
      this.#sessions.set(r.deviceId, s);
      if (r.decision === "commit") o.devices.finalizeSshStandby(r.deviceId, r.operationId);
      else if (!inactive(r)) Object.assign(r, { decision: "rollback", phase: "failed", error: interrupted });
    }
    for (const { deviceId, operationId } of o.devices.listSshStandbyOperations()) {
      o.devices.rollbackSshStandby(deviceId, operationId);
    }
    if (rows.length) this.#save();
    for (const s of this.#sessions.values()) this.#recover(s);
  }

  #save() { writeJsonFileAtomic(this.#file, [...this.#sessions.values()].map(s => s.row)); }
  #update(s: Session, patch: Partial<RecordState>) {
    const prev = s.row;
    s.row = { ...prev, ...patch };
    try { this.#save(); } catch (e) { s.row = prev; throw e; }
  }
  #arm(s: Session, ms: number) {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      const msg = s.row.phase === "waiting" ? "设备仍有任务或公网中继连接，请在空闲时重试。"
        : s.row.phase === "switching" ? "新服务或原公网中继未就绪，正在恢复 SSH 接入。" : "备用主机升级超时，请检查网络和设备状态。";
      this.#fail(s, msg);
    }, ms).unref();
  }
  #isAllowed(r: RecordState) {
    const { devices } = this.o;
    return !this.#closed && this.o.canChange() && devices.enabled &&
      devices.isActivePairedPrincipal(r.deviceId) && H.digest(devices.resolveClientSecret(r.deviceId) ?? "") === r.clientHash &&
      (devices.isLocalPrincipal(r.requester) || devices.isActivePairedPrincipal(r.requester)) &&
      !devices.isMobilePrincipal(r.requester) && !devices.isSshPrincipal(r.requester);
  }

  #fail(s: Session, error?: string) {
    const r = s.row;
    if (inactive(r) || this.#closed || this.#sessions.get(r.deviceId) !== s) return;
    this.#update(s, { decision: "rollback", phase: error ? "failed" : "cancelled", error });
    clearTimeout(s.timer); s.ac.abort(); s.probe = undefined; s.download = undefined;
    if (this.o.devices.rollbackSshStandby(r.deviceId, r.operationId)) this.o.refresh();
    this.#recover(s);
  }
  // A machine or Hub may have rebooted, losing the SSH bootstrap monitor. Only
  // re-run cleanup for the recorded operation, never run the install twice.
  #recover(s: Session) {
    const r = s.row;
    if (this.#closed || r.decision !== "rollback" || !r.launched || r.restored || !this.o.devices.enabled) return;
    if (s.recovery || s.recovering) return;
    s.recovery = setTimeout(() => {
      s.recovery = undefined;
      if (s.row.restored || this.#closed || this.#sessions.get(r.deviceId) !== s || !this.o.devices.enabled) return;
      const ssh = this.o.ssh();
      if (!ssh || !this.o.devices.getDeviceRecord(r.deviceId)?.hasSsh ||
          H.digest(this.o.devices.resolveClientSecret(r.deviceId) ?? "") !== r.clientHash) return;
      s.recovering = true;
      void this.#launch(s, ssh, true).catch(e => {
        if (!this.#closed && !s.row.restored && this.#sessions.get(r.deviceId) === s) {
          // The reverse tunnel has its own reconnect loop, which can finish
          // after this timer. Do not start a second installation on reconnect.
          if (e instanceof KuloHttpError && e.code === "device_offline") {
            s.recovering = false;
            this.#recover(s);
            return;
          }
          this.#update(s, { phase: "failed", error: "暂时无法确认旧客户端已恢复，请检查 SSH 连接后重试。" });
        }
      }).finally(() => { s.recovering = false; });
    }, 25_000).unref();
  }

  isBusy(id?: string) {
    return id ? this.#sessions.has(id) && !inactive(this.#sessions.get(id)!.row)
      : [...this.#sessions.values()].some(s => !inactive(s.row));
  }
  guard(id?: string) { if (this.isBusy(id)) conflict(); }
  view(d: P.InterconnectedDevice) {
    const r = this.#sessions.get(d.id)?.row;
    const capable = d.kind === "ssh" && !d.warmStandbyCapable && d.info?.platform === "linux" &&
      (d.info.arch === "x64" || d.info.arch === "arm64") && this.o.devices.getDeviceRecord(d.id)?.hasSsh && this.o.ssh();
    return {
      ...(capable ? { standbyUpgradeCapable: true } : {}),
      ...(r && r.decision !== "commit" ? { standbyUpgrade: { operationId: r.operationId, phase: r.phase, ...(r.error && { error: r.error }) } } : {}),
    };
  }

  start(id: string, requester: string) {
    this.guard(id);
    const { devices, env, updates } = this.o;
    const device = devices.getDeviceRecord(id), client = devices.resolveClientSecret(id), peer = env.getEnvDescriptor(id);
    const ssh = this.o.ssh();
    if (!ssh || !client || !device?.hasSsh || device.mobile || device.kind !== "ssh" || !peer?.online || peer.platform !== "linux" ||
        !["x64", "arm64"].includes(peer.arch) || devices.getStandbyRecord(id) || devices.getSshStandbyOperation(id)) {
      H.devErr("请选择在线且已绑定 SSH 的 Linux 设备。", 409, "standby_upgrade_unsupported");
    }
    if (updates.isUpdating(id)) conflict();
    const old = this.#sessions.get(id);
    if (old?.row.launched && !old.row.restored && old.row.decision === "rollback") {
      this.#recover(old);
      H.devErr("上次交接还在恢复中，确认原客户端已恢复后可重试。", 409, "standby_recovering");
    }
    const row: RecordState = {
      deviceId: id, requester, clientHash: H.digest(client), controlHash: "", hubId: devices.hubId,
      operationId: randomUUID(), phase: "preparing", decision: "pending", deadline: Date.now() + 35 * 60_000,
      arch: peer.arch, artifactSha256: "",
    };
    if (!this.#isAllowed(row)) denied();
    const s: Session = { row, ac: new AbortController() };
    this.#sessions.set(id, s);
    try { this.#save(); } catch (e) { this.#sessions.delete(id); throw e; }
    this.#arm(s, row.deadline - Date.now());
    void this.#prepare(s, ssh).catch(e => this.#fail(s, e instanceof KuloHttpError &&
      (e.code.startsWith("standby_") || e.code === "update_unconfigured") ? e.message : "无法验证正式运行包或启动 SSH 安装，请检查连接和主机更新。"));
  }
  cancel(id: string, operationId: unknown) {
    const s = this.#sessions.get(id);
    if (!s || s.row.operationId !== operationId || s.row.decision !== "pending") return conflict();
    this.#fail(s);
  }
  async #prepare(s: Session, ssh: NonNullable<ReturnType<UpgradeDeps["ssh"]>>) {
    const sha = await this.o.updates.standbyRelease(s.row.arch, s.ac.signal);
    s.ac.signal.throwIfAborted();
    if (!this.#isAllowed(s.row) || !/^[a-f0-9]{64}$/.test(sha)) denied();
    this.#update(s, { artifactSha256: sha });
    await this.#launch(s, ssh, false);
  }
  async #launch(s: Session, ssh: NonNullable<ReturnType<UpgradeDeps["ssh"]>>, rollback: boolean) {
    const { sha256 } = standbyBundle();
    const control = H.secret(), downloadTicket = H.secret();
    const { operationId, hubId, deviceId, artifactSha256 } = s.row;
    // An SSH retry must never invalidate the original monitor before it can
    // report that the old peer is back. Cleanup can only read/ack a rollback.
    this.#update(s, rollback ? { recoveryHash: H.digest(control) } : { controlHash: H.digest(control) });
    s.download = { hash: H.digest(downloadTicket), expires: Date.now() + 100_000 };
    await ssh.launchStandby({
      operationId, hubId, deviceId, version: P.KULO_VERSION, artifactSha256, control,
      downloadTicket, bootstrapSha256: sha256, rollback,
    }, rollback ? AbortSignal.timeout(100_000) : s.ac.signal);
  }

  bundle(id: string, b: Record<string, unknown>) {
    const s = this.#sessions.get(id);
    if (!s?.download || s.row.operationId !== b.operationId || s.download.expires < Date.now() ||
        typeof b.downloadTicket !== "string" || !H.equalSecret(s.download.hash, H.digest(b.downloadTicket))) return denied();
    s.download = undefined;
    return standbyBundle().body;
  }
  async control(id: string, b: Record<string, unknown>, direct: boolean) {
    const s = this.#sessions.get(id);
    if (!s || this.#closed || s.row.operationId !== b.operationId || typeof b.control !== "string" || !s.row.controlHash) return denied();
    const hash = H.digest(b.control);
    if (!H.equalSecret(hash, s.row.controlHash) && !(s.row.decision === "rollback" && s.row.recoveryHash &&
        (b.action === "status" || b.action === "restored") && H.equalSecret(hash, s.row.recoveryHash))) return denied();
    const result = await this.#action(s, b, direct);
    return { ...result, operationId: s.row.operationId, decision: s.row.decision };
  }

  async #action(s: Session, b: Record<string, unknown>, direct: boolean): Promise<Partial<E.StandbyReply>> {
    const r = s.row, { action } = b, id = r.deviceId;
    if (action === "restored" && r.decision === "rollback") {
      clearTimeout(s.recovery);
      this.#update(s, { restored: true });
      return {};
    }
    if (r.decision === "commit" && action === "confirm" && direct && this.o.devices.getSshStandbyOperation(id) === r.operationId) {
      this.#finalize(r);
    }
    if (inactive(r) || action === "status") return {};
    if (!this.#isAllowed(r)) { this.#fail(s, interrupted); return {}; }
    if (action === "failed") {
      this.#fail(s, typeof b.failure === "string" && Object.hasOwn(failureLabels, b.failure) ? failureLabels[b.failure] : interrupted);
      return {};
    }
    if (action === "downloading" && r.phase === "preparing") {
      this.#update(s, { phase: "downloading", launched: true });
      return {};
    }
    if (action === "verifying" && r.phase === "downloading") { this.#update(s, { phase: "verifying" }); return {}; }
    if (action === "installed" && (r.phase === "downloading" || r.phase === "verifying")) {
      try { await this.o.ensureDirect?.(); } catch { this.#fail(s, failureLabels.route); return {}; }
      if (s.ac.signal.aborted || !this.#isAllowed(r) || !["downloading", "verifying"].includes(s.row.phase)) return denied();
      const { hubEndpoints, hubSpkiSHA256 } = this.o.routes();
      const directRoutes = hubEndpoints?.filter(e => e.origin.startsWith("https:") && e.route !== "relay" && e.route !== "p2p" && e.tlsPinned !== false);
      if (!directRoutes?.length || !P.isValidSpkiSha256(hubSpkiSHA256)) { this.#fail(s, failureLabels.route); return {}; }
      this.#update(s, { phase: "probing" });
      this.#arm(s, 180_000);
      return { hubEndpoints: directRoutes, hubSpkiSHA256 };
    }
    if (!direct) return denied();
    if (action === "issue" && r.phase === "probing" && !s.probe) {
      s.probe = newProbe();
      this.#arm(s, 120_000);
      const { probeKey, probeNonce, challenge } = s.probe;
      return { probeKey, probeNonce, challenge };
    }
    if (action === "confirm" && r.decision === "granted") return this.#confirm(s);
    if (!s.probe || s.exchanging || s.probe.expiresAt <= Date.now() || r.decision !== "pending") return denied();
    const probe = s.probe;
    s.exchanging = true;
    try {
      if (action === "ready" && r.phase === "probing" && !probe.ticket) {
        const env = this.o.env.getEnvDescriptor(id);
        if (!env?.online) return denied();
        probe.proof = await verifyStandbyProbe(probe, r, env, b, s.ac.signal);
        this.#update(s, { phase: "waiting" });
        probe.ticket = H.secret();
        return { ticket: probe.ticket };
      }
      if (action === "redeem" && probe.ticket && probe.proof && typeof b.ticket === "string" &&
          H.equalSecret(probe.ticket, b.ticket) && r.phase === "waiting") return await this.#grant(s, probe.proof);
      return denied();
    } catch (e) {
      this.#fail(s, e instanceof KuloHttpError && e.code === "standby_unreachable" ? e.message : "未能核实候选主机或完成交接。");
      throw e;
    } finally { s.exchanging = false; }
  }

  #relayReady(id: string, idle: boolean) {
    const cfg = this.o.devices.getNodePublicAccess(id);
    if (!cfg?.enabled || cfg.allowRelay === false) return true;
    const report = this.o.env.getRelayStatus(id);
    return report?.state === "listening" && !!report.backhaulMode && report.listenPort === cfg.port && (!idle || report.activeConnections === 0);
  }
  async #grant(s: Session, proof: E.StandbyProbe): Promise<Partial<E.StandbyReply>> {
    const r = s.row, id = r.deviceId;
    const { env, devices } = this.o;
    const boot = await this.o.boot();
    try { await this.o.guardTasks(id); }
    catch (err) {
      if (err instanceof KuloHttpError && err.code === "remote_tasks_running") return {};
      throw err;
    }
    if (s.ac.signal.aborted || !s.probe || Date.now() >= s.probe.expiresAt || !this.#isAllowed(r) || this.o.updates.isUpdating(id)) return denied();
    if (!this.#relayReady(id, true)) return {};
    const envToken = H.secret();
    const ok = env.tryRetireSshPeer(id, envToken, () => {
      devices.upgradeSshStandby(id, r.operationId, { ...proof, envToken }, boot);
    });
    if (!ok) return {};
    s.probe = undefined;
    this.#update(s, { phase: "switching", decision: "granted" });
    this.#arm(s, 120_000);
    const device = devices.getStandbyRecord(id);
    if (!device?.syncToken) return denied();
    const cluster = devices.buildClusterTopology(boot.listenPort, boot.origin);
    await this.o.activated(devices.legacyLocalNodeId ?? boot.nodeId);
    if (s.ac.signal.aborted || !this.#isAllowed(r)) return denied();
    // Only the grant response contains the rotated credential. A lost response
    // cannot be replayed; the old client is restored unless the new host registers.
    return { config: {
      ...H.peerConfig(device, boot.origin, devices.hubId, cluster, this.o.routes()),
      localPort: proof.listenPort, publicAccess: device.publicAccess,
      standby: { enabled: true, syncToken: device.syncToken, publicKey: proof.standbyPublicKey, identityPublicKey: proof.identityPublicKey },
    } };
  }
  #confirm(s: Session): Partial<E.StandbyReply> {
    const r = s.row, id = r.deviceId;
    const dev = this.o.devices.getStandbyRecord(id), peer = this.o.env.getEnvDescriptor(id);
    if (!dev || this.o.devices.getSshStandbyOperation(id) !== r.operationId) return denied();
    if (!peer?.online || peer.updateMode !== "headless-runtime" || peer.kuloVersion !== P.KULO_VERSION ||
        peer.headlessReceipt?.archiveSha256 !== r.artifactSha256 || peer.arch !== r.arch || peer.platform !== "linux" ||
        !peer.capabilities.includes(P.WARM_STANDBY_CAPABILITY) || peer.standbyPublicKey !== dev.standbyPublicKey ||
        peer.identityPublicKey !== dev.identityPublicKey || peer.listenPort !== dev.listenPort || !this.#relayReady(id, false)) return {};
    this.#update(s, { decision: "commit" });
    clearTimeout(s.timer);
    this.#finalize(r);
    return {};
  }
  #finalize(r: RecordState) {
    this.o.devices.finalizeSshStandby(r.deviceId, r.operationId);
    this.o.refresh();
    this.o.ssh()?.remove(r.deviceId);
  }
  close() {
    this.#closed = true;
    for (const s of this.#sessions.values()) {
      clearTimeout(s.timer); clearTimeout(s.recovery); s.ac.abort();
    }
  }
}
