import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { DevicePeerConfig } from "@kulo/protocol";
import { HEX64_RE, ID_RE } from "./cluster-security.js";
import { LocalInstanceOwner } from "./local-instance.js";
import { detachActivePeer, peerScopeHubId, readPeerConfig, validatePeerConfig } from "./peer-config.js";
import { discoverDevicePeer } from "./peer-runtime-owner.js";
import {
  hasForbiddenPosixPermissions, isOwnerMismatch, readPrivateJson, removeReadonlyTreeSync, writePrivateJsonAtomic,
} from "./platform-fs.js";
import { StandbyUnit } from "./standby-unit.js";

const phases = ["prepared", "candidate", "retiring", "retired", "finalizing", "finalized", "rolled-back"] as const;
type Phase = typeof phases[number];
interface Snapshot {
  version: 1; operationId: string; deviceId: string; hubId: string; phase: Phase;
  original: DevicePeerConfig; pid: number; node: string; nodeHash: string; peerHash: string;
}
const invalid = () => new Error("备用主机升级记录与当前设备不一致，已停止操作。");
const changed = () => new Error("原 SSH 客户端或设备配对已变化，请核对后重试。");
const occupied = () => new Error("备用主机的独立目录已被占用，已保留其他 Kulo 配置。");
const exists = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });
const validPid = (n: number) => Number.isSafeInteger(n) && n > 1;

function privateDirectory(dir: string, create: boolean) {
  if (create && !exists(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  const st = exists(dir);
  if (!st) return false;
  if (!st.isDirectory() || isOwnerMismatch(st) || hasForbiddenPosixPermissions(st)) throw occupied();
  return true;
}

// Pin both launch files before retiring anything. The rollback caller can be
// running another Node executable, including one from the freshly installed host.
async function digest(file: string) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || (st.uid !== 0 && isOwnerMismatch(st)) || hasForbiddenPosixPermissions(st, 0o022)) throw changed();
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { flags: "r" })) hash.update(chunk);
  return hash.digest("hex");
}

function running(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw changed();
  }
}

async function exited(pid: number, ms: number) {
  const deadline = Date.now() + ms;
  while (running(pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(80);
  }
  return true;
}

/** Own only this operation's unit, data and install tree, never the desktop's profile. */
export class StandbyService {
  readonly root: string;
  readonly installRoot: string;
  readonly dataDir: string;
  readonly #unit: StandbyUnit;
  readonly #kulo = path.join(os.homedir(), ".kulo");
  readonly #profile = path.join(this.#kulo, "connection.json");
  readonly #peer = path.join(this.#kulo, "runtime", "peer.mjs");
  readonly #journal: string;

  constructor(readonly operationId: string, readonly deviceId: string, readonly hubId: string) {
    if (![operationId, deviceId, hubId].every(s => typeof s === "string" && ID_RE.test(s))) throw invalid();
    this.root = path.join(this.#kulo, "standby-host", operationId);
    this.installRoot = path.join(this.root, "runtime");
    this.dataDir = path.join(this.root, "data");
    this.#journal = path.join(this.root, "service.json");
    this.#unit = new StandbyUnit(this.root);
  }

  get phase(): Phase | undefined { return this.#read()?.phase; }

  #directories(create: boolean) {
    return privateDirectory(this.#kulo, false) && privateDirectory(path.dirname(this.root), create) && privateDirectory(this.root, create);
  }

  #read(): Snapshot | undefined {
    if (!this.#directories(false)) return;
    const s = readPrivateJson<Snapshot>(this.#journal, { checkOwner: true });
    if (s === undefined) return;
    if (!s || s.version !== 1 || !phases.includes(s.phase) || s.operationId !== this.operationId ||
        s.deviceId !== this.deviceId || s.hubId !== this.hubId || !validPid(s.pid) ||
        typeof s.node !== "string" || !path.isAbsolute(s.node) || !HEX64_RE.test(s.nodeHash) || !HEX64_RE.test(s.peerHash)) throw invalid();
    const cfg = validatePeerConfig(s.original);
    if (cfg.deviceId !== this.deviceId || peerScopeHubId(cfg) !== this.hubId || cfg.standby?.enabled) throw invalid();
    return { ...s, original: cfg };
  }

  #require(...allowed: Phase[]) {
    const s = this.#read();
    if (!s || !allowed.includes(s.phase)) throw invalid();
    return s;
  }

  #mark(s: Snapshot, phase: Phase) { writePrivateJsonAtomic(this.#journal, { ...s, phase }); }

  #current(old?: DevicePeerConfig) {
    const cfg = readPeerConfig(this.#profile);
    if (!cfg || cfg.deviceId !== this.deviceId || peerScopeHubId(cfg) !== this.hubId || cfg.standby?.enabled ||
        (old && (old.clientToken !== cfg.clientToken || old.envToken !== cfg.envToken || old.rootDir !== cfg.rootDir))) throw changed();
    return cfg;
  }

  async #legacyPid(cfg: DevicePeerConfig, timeoutMs = 3_000) {
    const found = await discoverDevicePeer(cfg, undefined, this.#profile, timeoutMs);
    if (!found) return;
    const pid = found.status.pid, file = path.join(this.#kulo, "peer.pid"), st = exists(file);
    if (found.status.role !== "joined" || !validPid(pid) || pid === process.pid || !st?.isFile() || isOwnerMismatch(st) ||
        st.size > 24 || fs.readFileSync(file, "utf8").trim() !== String(pid)) throw changed();
    return pid;
  }

  async prepare(): Promise<DevicePeerConfig> {
    const prior = this.#read();
    if (prior && prior.phase !== "prepared") throw invalid();
    if (!privateDirectory(this.#kulo, false) || !privateDirectory(path.dirname(this.#peer), false)) throw changed();
    const cfg = this.#current(prior?.original);
    await this.#unit.preflight();
    const node = fs.realpathSync(process.execPath);
    const [nodeHash, peerHash] = await Promise.all([digest(node), digest(this.#peer)]);
    const pid = await this.#legacyPid(cfg);
    if (!pid || (prior && (prior.pid !== pid || prior.nodeHash !== nodeHash || prior.peerHash !== peerHash))) throw changed();
    if (!this.#directories(true) || exists(this.installRoot) || exists(this.dataDir)) throw occupied();
    this.#mark({
      version: 1, operationId: this.operationId, deviceId: this.deviceId, hubId: this.hubId, phase: "prepared",
      original: cfg, pid, node, nodeHash, peerHash,
    }, "prepared");
    return cfg;
  }

  #lock() {
    return LocalInstanceOwner.acquire({ directory: this.root, name: "standby-service" }, "另一个进程正在交接备用主机，请稍后重试。");
  }

  async start(executable: string) {
    if (!this.#read()) throw invalid();
    const lock = this.#lock();
    try {
      const s = this.#require("prepared", "candidate");
      if (executable !== path.join(this.installRoot, "current/bin/kulo-host") || !privateDirectory(this.installRoot, false) ||
          !fs.realpathSync(executable).startsWith(path.join(fs.realpathSync(this.installRoot), "releases") + path.sep)) throw invalid();
      if (await this.#legacyPid(this.#current(s.original)) !== s.pid) throw changed();
      this.#mark(s, "candidate");
      await this.#unit.start();
    } finally { lock.close(); }
  }

  async check() {
    this.#require("candidate", "retiring", "retired", "finalizing", "finalized");
    await this.#unit.check(process.pid);
  }

  /** Only after a verified grant. Let a modern peer consume 4010 and drain first. */
  async retire() {
    const s = this.#require("candidate", "retiring", "retired");
    if (s.phase === "retired") return;
    await this.#unit.check(process.pid);
    const cfg = this.#current(s.original);
    this.#mark(s, "retiring");
    if (s.pid !== process.pid && !await exited(s.pid, 1_000)) {
      // Older bundles reconnect on every close code. An unauthenticated pid
      // file alone is never authority to signal a process.
      // The HTTP listener can disappear before a final 15s relay drain releases the ownership lock.
      const pid = await this.#legacyPid(cfg, 16_000);
      if (pid !== undefined) {
        if (pid !== s.pid) throw changed();
        try { process.kill(pid, "SIGTERM"); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw changed(); }
        if (!await exited(s.pid, 15_000)) throw new Error("原客户端仍在运行，无法安全交接公网中继。");
      }
    }
    if (await this.#legacyPid(this.#current(s.original))) throw changed();
    this.#mark(s, "retired");
  }

  async #revive(s: Snapshot) {
    const cfg = this.#current(s.original);
    if (await this.#legacyPid(cfg)) return;
    if (!privateDirectory(path.dirname(this.#peer), false) ||
        await digest(s.node) !== s.nodeHash || await digest(this.#peer) !== s.peerHash) throw changed();
    const child = spawn(s.node, [this.#peer, "start", "--config", this.#profile], {
      detached: true, stdio: "ignore", env: { ...process.env, KULO_PEER_CONFIG: this.#profile },
    });
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve).once("error", reject); });
    child.unref();
    for (const end = Date.now() + 15_000; Date.now() < end; ) {
      if (child.exitCode !== null || child.signalCode) break;
      await sleep(150);
      if (await this.#legacyPid(cfg) === child.pid) return;
    }
    throw new Error("未能确认原客户端已恢复，请在目标设备检查 Kulo。");
  }

  /** Called from SSH, never by the unit being stopped. An absent journal owns nothing. */
  async rollback() {
    if (!this.#read()) return;
    const lock = this.#lock();
    try {
      const s = this.#require("prepared", "candidate", "retiring", "retired", "rolled-back");
      if (s.phase === "rolled-back") return;
      if (s.phase !== "prepared") await this.#unit.stop();
      await this.#revive(s);
      // A power loss during download can bypass the installer's finally block.
      const staging = fs.readdirSync(this.root).filter(n => /^\.standby-install-[A-Za-z0-9]{6}$/.test(n));
      for (const dir of [this.installRoot, this.dataDir, ...staging.map(n => path.join(this.root, n))]) {
        if (privateDirectory(dir, false)) removeReadonlyTreeSync(dir);
      }
      this.#mark(s, "rolled-back");
    } finally { lock.close(); }
  }

  /** Keep the live relay and switch only the *next* boot to the normal host command. */
  async finalize() {
    const s = this.#require("retired", "finalizing", "finalized");
    if (s.phase === "finalized") return;
    const hosted = readPeerConfig(path.join(this.dataDir, "peer", "connection.json"));
    if (!hosted?.standby?.enabled || hosted.deviceId !== s.deviceId || peerScopeHubId(hosted) !== s.hubId ||
        hosted.clientToken !== s.original.clientToken || hosted.envToken === s.original.envToken) throw invalid();
    await this.#unit.check(process.pid);
    this.#mark(s, "finalizing");
    await this.#unit.finalize();
    // The old lightweight launcher cannot reconnect with the retired identity.
    // Keep the private snapshot, and never detach a replacement pairing.
    if (exists(this.#profile)) detachActivePeer(this.#current(s.original), this.#profile);
    this.#mark(s, "finalized");
  }
}
