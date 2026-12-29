import { randomBytes } from "node:crypto";
import type * as P from "@kulo/protocol";
import { cloneJson } from "./core/json-store.js";
import { compact, isRecord } from "./core/validation.js";
import { DeviceConnectionError } from "./device-helpers.js";
import { sshTargetKey, validateDeviceSshAddRequest, type DeviceSshConnector, type DeviceSshRecord } from "./device-ssh.js";

type Job = P.DeviceSshOnboardingJob;
type AddReq = P.DeviceSshAddRequest;
const CMD_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const JOB_RE = /^sshjob-[a-f0-9]{16}$/;
const ADDING_MSG = "正在通过此 SSH 凭据接入设备，请稍候。";
const CX_CODE = "device_ssh_cancelled";

export class DeviceSshJobError extends DeviceConnectionError {
  readonly jobId?: string; readonly job?: Job;
  constructor(msg: string, status: number, code: string, d?: { jobId?: string; job?: Job }) {
    super(msg, status, code); this.jobId = d?.jobId; this.job = d?.job;
  }
}
export interface DeviceSshJobManagerDeps {
  connector: Pick<DeviceSshConnector, "add" | "isAddingConnection" | "remove">;
  inspectSshCredential: (id: string) => { connection?: { id: string; name: string }; boundDevice?: { id: string; name: string }; eligible: boolean; reason?: string };
  inspectLocalSshHost?: (alias: string, sshSourceDeviceId?: string) => { boundDevice?: { id: string; name: string }; eligible: boolean; reason?: string };
  isEnabled: () => boolean; recordSsh: (r: DeviceSshRecord) => void; removeDevice: (id: string) => void;
  resolveDevice: (id: string) => P.InterconnectedDevice | undefined; toHttpError: (e: unknown) => DeviceConnectionError;
  onJobUpdate?: (job: Job) => void; retentionMs?: number; now?: () => number;
}
interface Entry { snap: Job; req: AddReq; key: string; cmdId?: string; ac: AbortController; done: Promise<void> }

// Pairing has already succeeded at this point. An unsaved connection must not leave a paired device behind.
export function finishSshPairing(
  record: DeviceSshRecord, connector: Pick<DeviceSshConnector, "remove">,
  devices: { recordSsh(record: DeviceSshRecord): void; remove(deviceId: string): void }, cancelled = false,
) {
  const discard = () => {
    try { connector.remove(record.deviceId); } finally { devices.remove(record.deviceId); }
  };
  if (cancelled) return discard();
  try { devices.recordSsh(record); } catch (err) { discard(); throw err; }
}

function jobErr(msg: string, status: number, code: string, d?: { jobId?: string; job?: Job }): never {
  throw new DeviceSshJobError(msg, status, code, d);
}
const sameReq = (a: AddReq, b: AddReq) =>
  sshTargetKey(a) === sshTargetKey(b) && (a.name ?? "") === (b.name ?? "") && (a.rootDir ?? "") === (b.rootDir ?? "");
const isTerm = (s: Job["status"]) => s === "succeeded" || s === "failed" || s === "cancelled";

export class DeviceSshJobManager {
  readonly #d: DeviceSshJobManagerDeps;
  readonly #jobs = new Map<string, Entry>();
  readonly #byCmd = new Map<string, string>();
  readonly #active = new Map<string, string>();
  readonly #retainMs: number;
  readonly #now: () => number;

  constructor(deps: DeviceSshJobManagerDeps) { this.#d = deps; this.#retainMs = deps.retentionMs ?? 15 * 60_000; this.#now = deps.now ?? Date.now; }
  #emit(j: Job) { this.#d.onJobUpdate?.(cloneJson(j)); }
  #lookup(id: string) { this.#prune(); return JOB_RE.test(id) ? this.#jobs.get(id) : undefined; }

  #evict(e: Entry) {
    const id = e.snap.jobId;
    this.#jobs.delete(id);
    if (e.cmdId && this.#byCmd.get(e.cmdId) === id) this.#byCmd.delete(e.cmdId);
    if (this.#active.get(e.key) === id) this.#active.delete(e.key);
  }

  #prune() {
    const cutoff = this.#now() - this.#retainMs, term: Entry[] = [];
    for (const e of this.#jobs.values()) {
      if (!isTerm(e.snap.status)) continue;
      if ((e.snap.finishedAt ?? e.snap.updatedAt) <= cutoff) this.#evict(e); else term.push(e);
    }
    if (term.length > 50) {
      term.sort((a, b) => (a.snap.finishedAt ?? a.snap.updatedAt) - (b.snap.finishedAt ?? b.snap.updatedAt));
      for (const e of term.slice(0, term.length - 50)) this.#evict(e);
    }
  }

  #cancelEntry(e: Entry) {
    if (e.snap.status === "running") { e.snap.status = "cancelling"; e.snap.updatedAt = this.#now(); this.#emit(e.snap); e.ac.abort(); }
    else if (e.snap.status === "cancelling" && !e.ac.signal.aborted) e.ac.abort();
  }

  start(raw: P.DeviceSshJobCreateRequest): { job: Job; deduplicated: boolean } {
    this.#prune();
    if (!this.#d.isEnabled()) jobErr("请先开启设备互联。", 409, "device_interconnection_disabled");
    let req: AddReq;
    try { req = validateDeviceSshAddRequest(raw); } catch (e) { throw this.#d.toHttpError(e); }

    let cmdId: string | undefined;
    if (isRecord(raw) && raw.commandId !== undefined) {
      if (typeof raw.commandId !== "string" || !CMD_RE.test(raw.commandId.trim())) jobErr("操作幂等标识无效。", 400, "invalid_device_ssh_command_id");
      cmdId = raw.commandId.trim();
    }
    if (cmdId) {
      const ex = this.#jobs.get(this.#byCmd.get(cmdId) ?? "");
      if (ex) {
        if (!sameReq(ex.req, req)) jobErr("该操作标识已用于其他 SSH 设备装配任务。", 409, "device_ssh_command_conflict", { jobId: ex.snap.jobId, job: cloneJson(ex.snap) });
        return { job: cloneJson(ex.snap), deduplicated: true };
      }
    }
    const key = sshTargetKey(req);
    const act = this.#jobs.get(this.#active.get(key) ?? "");
    if (act && !isTerm(act.snap.status)) {
      if (act.snap.status === "running" && sameReq(act.req, req)) {
        if (cmdId && !act.cmdId) { act.cmdId = cmdId; this.#byCmd.set(cmdId, act.snap.jobId); }
        return { job: cloneJson(act.snap), deduplicated: true };
      }
      jobErr(act.snap.status === "cancelling" ? "正在取消上一次 SSH 装配，请稍候。" : ADDING_MSG, 409, "device_ssh_adding", { jobId: act.snap.jobId, job: cloneJson(act.snap) });
    }
    if (this.#d.connector.isAddingConnection(key)) jobErr(ADDING_MSG, 409, "device_ssh_adding");

    let resolvedName = req.name;
    if (req.connectionId) {
      const check = this.#d.inspectSshCredential(req.connectionId);
      if (!check.eligible) {
        if (check.boundDevice) jobErr(check.reason ?? `此 SSH 凭据已关联设备「${check.boundDevice.name}」，请勿重复添加。`, 409, "device_ssh_credential_bound");
        jobErr(check.reason ?? "请选择已验证的 SSH 凭据。", 400, "device_ssh_credential_ineligible");
      }
      resolvedName ??= check.connection?.name;
    } else if (req.sshConfigHost) {
      const check = this.#d.inspectLocalSshHost?.(req.sshConfigHost, req.sshSourceDeviceId);
      if (check && !check.eligible) {
        if (check.boundDevice) jobErr(check.reason ?? `此 SSH 主机已关联设备「${check.boundDevice.name}」，请勿重复添加。`, 409, "device_ssh_local_host_bound");
        jobErr(check.reason ?? "所选 SSH 主机暂不可用。", 400, "device_ssh_local_host_ineligible");
      }
      resolvedName ??= req.sshConfigHost;
    }
    const startedAt = this.#now(), jobId = `sshjob-${randomBytes(8).toString("hex")}`, ac = new AbortController();
    const snap: Job = compact({
      jobId, ...req, name: resolvedName,
      status: "running" as const, stage: "probing" as const, startedAt, updatedAt: startedAt,
    });
    let resolveDone!: () => void;
    const entry: Entry = { snap, req, key, cmdId, ac, done: new Promise<void>((r) => { resolveDone = r; }) };
    this.#jobs.set(jobId, entry); this.#active.set(key, jobId);
    if (cmdId) this.#byCmd.set(cmdId, jobId);
    this.#emit(snap); void this.#run(entry, resolveDone);
    return { job: cloneJson(snap), deduplicated: false };
  }

  async #run(e: Entry, resolveDone: () => void) {
    const { snap, req, ac } = e;
    const finish = (p: Partial<Job>) => { const now = this.#now(); Object.assign(snap, p, { updatedAt: now, finishedAt: now }); };
    try {
      const rec = await this.#d.connector.add(req, {
        signal: ac.signal, jobId: snap.jobId,
        onProgress: (p: P.DeviceSshOnboardingStatus) => {
          if (isTerm(snap.status)) return;
          snap.stage = p.stage; snap.updatedAt = p.updatedAt; if (p.deviceId) snap.deviceId = p.deviceId;
          this.#emit(snap);
        },
      });
      finishSshPairing(rec, this.#d.connector, { recordSsh: this.#d.recordSsh, remove: this.#d.removeDevice }, ac.signal.aborted);
      if (ac.signal.aborted) {
        finish({ status: "cancelled", error: "设备接入已取消。", errorCode: CX_CODE });
      } else {
        const device = this.#d.resolveDevice(rec.deviceId);
        finish({ status: "succeeded", deviceId: rec.deviceId, ...(device && { device }) });
      }
    } catch (err) {
      const m = this.#d.toHttpError(err), cx = ac.signal.aborted || m.code === CX_CODE;
      finish({ status: cx ? "cancelled" : "failed", error: m.message, errorCode: cx ? CX_CODE : m.code });
    } finally {
      if (this.#active.get(e.key) === snap.jobId) this.#active.delete(e.key);
      this.#emit(snap); this.#prune(); resolveDone();
    }
  }

  get(id: string) { const e = this.#lookup(id); return e && cloneJson(e.snap); }
  list() { this.#prune(); return [...this.#jobs.values()].sort((a, b) => b.snap.startedAt - a.snap.startedAt).map((e) => cloneJson(e.snap)); }

  cancel(id: string): Job {
    const e = this.#lookup(id);
    if (!e) jobErr("找不到对应的 SSH 装配任务。", 404, "device_ssh_job_not_found");
    if (e.snap.status === "succeeded" || e.snap.status === "failed") jobErr("该 SSH 装配任务已结束，无法取消。", 409, "device_ssh_job_already_finished", { jobId: id, job: cloneJson(e.snap) });
    this.#cancelEntry(e);
    return cloneJson(e.snap);
  }

  cancelAll() { for (const e of this.#jobs.values()) this.#cancelEntry(e); }
  async waitFor(id: string) { const e = this.#jobs.get(id); if (!e) return; await e.done; return this.get(id); }
}
