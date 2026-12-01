import { randomBytes } from "node:crypto";
import type {
  DeviceSshAddRequest,
  DeviceSshJobCreateRequest,
  DeviceSshOnboardingJob,
  DeviceSshOnboardingStatus,
  InterconnectedDevice,
} from "@kulo/protocol";
import { DeviceConnectionError } from "./device-helpers.js";
import {
  validateDeviceSshAddRequest,
  type DeviceSshConnector,
  type DeviceSshRecord,
} from "./device-ssh.js";

const COMMAND_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const JOB_ID_RE = /^sshjob-[a-f0-9]{16}$/;
const DEFAULT_RETENTION_MS = 15 * 60_000;
const MAX_RETAINED_TERMINAL = 50;

export class DeviceSshJobError extends DeviceConnectionError {
  readonly jobId?: string;
  readonly job?: DeviceSshOnboardingJob;

  constructor(
    message: string,
    status: number,
    code: string,
    details?: { jobId?: string; job?: DeviceSshOnboardingJob },
  ) {
    super(message, status, code);
    this.jobId = details?.jobId;
    this.job = details?.job;
  }
}

export interface DeviceSshJobManagerDeps {
  connector: Pick<DeviceSshConnector, "add" | "isAddingConnection" | "remove">;
  inspectSshCredential: (connectionId: string) => {
    connection?: { id: string; name: string };
    boundDevice?: { id: string; name: string };
    eligible: boolean;
    reason?: string;
  };
  isEnabled: () => boolean;
  recordSsh: (record: DeviceSshRecord) => void;
  removeDevice: (deviceId: string) => void;
  resolveDevice: (deviceId: string) => InterconnectedDevice | undefined;
  toHttpError: (error: unknown) => DeviceConnectionError;
  onJobUpdate?: (job: DeviceSshOnboardingJob) => void;
  retentionMs?: number;
  now?: () => number;
}

interface InternalJob {
  snapshot: DeviceSshOnboardingJob;
  request: DeviceSshAddRequest;
  commandId?: string;
  controller: AbortController;
  done: Promise<void>;
}

function cloneJob(job: DeviceSshOnboardingJob): DeviceSshOnboardingJob {
  return {
    ...job,
    ...(job.device ? { device: structuredClone(job.device) } : {}),
  };
}

function sameNormalizedRequest(a: DeviceSshAddRequest, b: DeviceSshAddRequest): boolean {
  return a.connectionId === b.connectionId && (a.name ?? "") === (b.name ?? "") && (a.rootDir ?? "") === (b.rootDir ?? "");
}

function isTerminal(status: DeviceSshOnboardingJob["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

/**
 * Manages detached asynchronous SSH device onboarding jobs so mobile and web clients
 * can submit, poll, subscribe via WS, deduplicate retries, and cancel explicitly
 * without tying long-running remote installs to a single HTTP connection.
 */
export class DeviceSshJobManager {
  readonly #deps: DeviceSshJobManagerDeps;
  readonly #jobs = new Map<string, InternalJob>();
  readonly #byCommandId = new Map<string, string>();
  readonly #activeByConnectionId = new Map<string, string>();
  readonly #retentionMs: number;
  readonly #now: () => number;

  constructor(deps: DeviceSshJobManagerDeps) {
    this.#deps = deps;
    this.#retentionMs = deps.retentionMs ?? DEFAULT_RETENTION_MS;
    this.#now = deps.now ?? (() => Date.now());
  }

  #emit(job: DeviceSshOnboardingJob): void {
    this.#deps.onJobUpdate?.(cloneJob(job));
  }

  #prune(): void {
    const cutoff = this.#now() - this.#retentionMs;
    const terminal: InternalJob[] = [];
    for (const entry of this.#jobs.values()) {
      if (!isTerminal(entry.snapshot.status)) continue;
      if ((entry.snapshot.finishedAt ?? entry.snapshot.updatedAt) <= cutoff) {
        this.#evict(entry);
      } else {
        terminal.push(entry);
      }
    }
    if (terminal.length > MAX_RETAINED_TERMINAL) {
      terminal.sort((a, b) => (a.snapshot.finishedAt ?? a.snapshot.updatedAt) - (b.snapshot.finishedAt ?? b.snapshot.updatedAt));
      for (const entry of terminal.slice(0, terminal.length - MAX_RETAINED_TERMINAL)) {
        this.#evict(entry);
      }
    }
  }

  #evict(entry: InternalJob): void {
    const id = entry.snapshot.jobId;
    this.#jobs.delete(id);
    if (entry.commandId && this.#byCommandId.get(entry.commandId) === id) {
      this.#byCommandId.delete(entry.commandId);
    }
    if (this.#activeByConnectionId.get(entry.request.connectionId) === id) {
      this.#activeByConnectionId.delete(entry.request.connectionId);
    }
  }

  start(raw: DeviceSshJobCreateRequest): { job: DeviceSshOnboardingJob; deduplicated: boolean } {
    this.#prune();
    if (!this.#deps.isEnabled()) {
      throw new DeviceSshJobError("请先开启设备互联。", 409, "device_interconnection_disabled");
    }
    let request: DeviceSshAddRequest;
    try {
      request = validateDeviceSshAddRequest(raw);
    } catch (error) {
      throw this.#deps.toHttpError(error);
    }
    let commandId: string | undefined;
    if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.commandId !== undefined) {
      if (typeof raw.commandId !== "string" || !COMMAND_ID_RE.test(raw.commandId.trim())) {
        throw new DeviceSshJobError("操作幂等标识无效。", 400, "invalid_device_ssh_command_id");
      }
      commandId = raw.commandId.trim();
    }

    if (commandId) {
      const existingId = this.#byCommandId.get(commandId);
      const existing = existingId ? this.#jobs.get(existingId) : undefined;
      if (existing) {
        if (!sameNormalizedRequest(existing.request, request)) {
          throw new DeviceSshJobError(
            "该操作标识已用于其他 SSH 设备装配任务。",
            409,
            "device_ssh_command_conflict",
            { jobId: existing.snapshot.jobId, job: cloneJob(existing.snapshot) },
          );
        }
        return { job: cloneJob(existing.snapshot), deduplicated: true };
      }
    }

    const activeId = this.#activeByConnectionId.get(request.connectionId);
    const active = activeId ? this.#jobs.get(activeId) : undefined;
    if (active && !isTerminal(active.snapshot.status)) {
      if (active.snapshot.status === "running" && sameNormalizedRequest(active.request, request)) {
        if (commandId && !active.commandId) {
          active.commandId = commandId;
          this.#byCommandId.set(commandId, active.snapshot.jobId);
        }
        return { job: cloneJob(active.snapshot), deduplicated: true };
      }
      throw new DeviceSshJobError(
        active.snapshot.status === "cancelling"
          ? "正在取消上一次 SSH 装配，请稍候。"
          : "正在通过此 SSH 凭据接入设备，请稍候。",
        409,
        "device_ssh_adding",
        { jobId: active.snapshot.jobId, job: cloneJob(active.snapshot) },
      );
    }

    if (this.#deps.connector.isAddingConnection(request.connectionId)) {
      throw new DeviceSshJobError("正在通过此 SSH 凭据接入设备，请稍候。", 409, "device_ssh_adding");
    }

    const check = this.#deps.inspectSshCredential(request.connectionId);
    if (!check.eligible) {
      if (check.boundDevice) {
        throw new DeviceSshJobError(
          check.reason ?? `此 SSH 凭据已关联设备「${check.boundDevice.name}」，请勿重复添加。`,
          409,
          "device_ssh_credential_bound",
        );
      }
      throw new DeviceSshJobError(
        check.reason ?? "请选择已验证的 SSH 凭据。",
        400,
        "device_ssh_credential_ineligible",
      );
    }

    const startedAt = this.#now();
    const jobId = `sshjob-${randomBytes(8).toString("hex")}`;
    const controller = new AbortController();
    const snapshot: DeviceSshOnboardingJob = {
      jobId,
      connectionId: request.connectionId,
      ...(request.name ?? check.connection?.name ? { name: request.name ?? check.connection?.name } : {}),
      ...(request.rootDir ? { rootDir: request.rootDir } : {}),
      status: "running",
      stage: "probing",
      startedAt,
      updatedAt: startedAt,
    };

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const entry: InternalJob = { snapshot, request, commandId, controller, done };
    this.#jobs.set(jobId, entry);
    this.#activeByConnectionId.set(request.connectionId, jobId);
    if (commandId) this.#byCommandId.set(commandId, jobId);
    this.#emit(snapshot);

    void this.#runJob(entry, resolveDone);
    return { job: cloneJob(snapshot), deduplicated: false };
  }

  async #runJob(entry: InternalJob, resolveDone: () => void): Promise<void> {
    const { snapshot, request, controller } = entry;
    const onProgress = (progress: DeviceSshOnboardingStatus) => {
      if (isTerminal(snapshot.status)) return;
      snapshot.stage = progress.stage;
      snapshot.updatedAt = progress.updatedAt;
      if (progress.deviceId) snapshot.deviceId = progress.deviceId;
      this.#emit(snapshot);
    };
    try {
      const record = await this.#deps.connector.add(request, {
        signal: controller.signal,
        jobId: snapshot.jobId,
        onProgress,
      });
      if (controller.signal.aborted) {
        this.#deps.connector.remove(record.deviceId);
        this.#deps.removeDevice(record.deviceId);
        const now = this.#now();
        snapshot.status = "cancelled";
        snapshot.updatedAt = now;
        snapshot.finishedAt = now;
        snapshot.error = "设备接入已取消。";
        snapshot.errorCode = "device_ssh_cancelled";
      } else {
        this.#deps.recordSsh(record);
        const device = this.#deps.resolveDevice(record.deviceId);
        const now = this.#now();
        snapshot.status = "succeeded";
        snapshot.deviceId = record.deviceId;
        if (device) snapshot.device = device;
        snapshot.updatedAt = now;
        snapshot.finishedAt = now;
      }
    } catch (error) {
      const mapped = this.#deps.toHttpError(error);
      const cancelled = controller.signal.aborted || mapped.code === "device_ssh_cancelled";
      const now = this.#now();
      snapshot.status = cancelled ? "cancelled" : "failed";
      snapshot.updatedAt = now;
      snapshot.finishedAt = now;
      snapshot.error = mapped.message;
      snapshot.errorCode = cancelled ? "device_ssh_cancelled" : mapped.code;
    } finally {
      if (this.#activeByConnectionId.get(request.connectionId) === snapshot.jobId) {
        this.#activeByConnectionId.delete(request.connectionId);
      }
      this.#emit(snapshot);
      this.#prune();
      resolveDone();
    }
  }

  get(jobId: string): DeviceSshOnboardingJob | undefined {
    this.#prune();
    if (!JOB_ID_RE.test(jobId)) return undefined;
    const entry = this.#jobs.get(jobId);
    return entry ? cloneJob(entry.snapshot) : undefined;
  }

  list(): DeviceSshOnboardingJob[] {
    this.#prune();
    return [...this.#jobs.values()]
      .sort((a, b) => b.snapshot.startedAt - a.snapshot.startedAt)
      .map((entry) => cloneJob(entry.snapshot));
  }

  cancel(jobId: string): DeviceSshOnboardingJob {
    this.#prune();
    if (!JOB_ID_RE.test(jobId)) {
      throw new DeviceSshJobError("找不到对应的 SSH 装配任务。", 404, "device_ssh_job_not_found");
    }
    const entry = this.#jobs.get(jobId);
    if (!entry) {
      throw new DeviceSshJobError("找不到对应的 SSH 装配任务。", 404, "device_ssh_job_not_found");
    }
    if (entry.snapshot.status === "succeeded" || entry.snapshot.status === "failed") {
      throw new DeviceSshJobError(
        "该 SSH 装配任务已结束，无法取消。",
        409,
        "device_ssh_job_already_finished",
        { jobId, job: cloneJob(entry.snapshot) },
      );
    }
    if (entry.snapshot.status === "cancelled" || entry.snapshot.status === "cancelling") {
      return cloneJob(entry.snapshot);
    }
    entry.snapshot.status = "cancelling";
    entry.snapshot.updatedAt = this.#now();
    this.#emit(entry.snapshot);
    entry.controller.abort();
    return cloneJob(entry.snapshot);
  }

  cancelAll(): void {
    for (const entry of this.#jobs.values()) {
      if (entry.snapshot.status === "running") {
        entry.snapshot.status = "cancelling";
        entry.snapshot.updatedAt = this.#now();
        this.#emit(entry.snapshot);
        entry.controller.abort();
      } else if (entry.snapshot.status === "cancelling" && !entry.controller.signal.aborted) {
        entry.controller.abort();
      }
    }
  }

  async waitFor(jobId: string): Promise<DeviceSshOnboardingJob | undefined> {
    const entry = this.#jobs.get(jobId);
    if (!entry) return undefined;
    await entry.done;
    return this.get(jobId);
  }
}
