export interface ApnsDispatchQueueOptions {
  maxConcurrentPerDevice?: number;
  maxPendingPerDevice?: number;
}

interface DispatchResult {
  ok: boolean;
  reason?: string;
}

export interface ApnsDispatchFailure {
  ok: false;
  reason: "Superseded" | "QueueFull" | "DispatchSuppressed" | "ApnsDispatchFailed";
}

interface DispatchJob<TResult> {
  collapseId: string;
  run(): Promise<TResult> | TResult;
  settle(result: TResult | ApnsDispatchFailure): void;
}

interface DeviceQueue<TResult> {
  active: Set<string>;
  pending: DispatchJob<TResult>[];
}

export class ApnsDispatchQueue<TResult extends DispatchResult = DispatchResult> {
  readonly #devices = new Map<string, DeviceQueue<TResult>>();
  readonly #maxConcurrent: number;
  readonly #maxPending: number;
  #closed = false;

  constructor({ maxConcurrentPerDevice = 2, maxPendingPerDevice = 64 }: ApnsDispatchQueueOptions = {}) {
    if (!Number.isSafeInteger(maxConcurrentPerDevice) || maxConcurrentPerDevice < 1 ||
        !Number.isSafeInteger(maxPendingPerDevice) || maxPendingPerDevice < 0) {
      throw new RangeError("Invalid APNs dispatch queue limits.");
    }
    this.#maxConcurrent = maxConcurrentPerDevice;
    this.#maxPending = maxPendingPerDevice;
  }

  get deviceCount(): number { return this.#devices.size; }
  activeCount(deviceId: string): number { return this.#devices.get(deviceId)?.active.size ?? 0; }
  pendingCount(deviceId: string): number { return this.#devices.get(deviceId)?.pending.length ?? 0; }

  enqueue(deviceId: string, collapseId: string, run: DispatchJob<TResult>["run"]): Promise<TResult | ApnsDispatchFailure> {
    if (this.#closed) return Promise.resolve({ ok: false, reason: "DispatchSuppressed" });
    let queue = this.#devices.get(deviceId);
    if (!queue) {
      queue = { active: new Set(), pending: [] };
      this.#devices.set(deviceId, queue);
    }
    if (!this.#maxPending && (queue.active.has(collapseId) || queue.active.size >= this.#maxConcurrent)) {
      return Promise.resolve({ ok: false, reason: "QueueFull" });
    }
    return new Promise(resolve => {
      const job = { collapseId, run, settle: resolve };
      const index = queue.pending.findIndex(entry => entry.collapseId === collapseId);
      if (index >= 0) {
        queue.pending[index]!.settle({ ok: false, reason: "Superseded" });
        queue.pending[index] = job;
      } else {
        if (queue.pending.length >= this.#maxPending) queue.pending.shift()?.settle({ ok: false, reason: "QueueFull" });
        queue.pending.push(job);
      }
      this.#pump(deviceId, queue);
    });
  }

  #pump(deviceId: string, queue: DeviceQueue<TResult>): void {
    while (queue.active.size < this.#maxConcurrent) {
      const index = queue.pending.findIndex(job => !queue.active.has(job.collapseId));
      if (index < 0) break;
      const job = queue.pending.splice(index, 1)[0]!;
      queue.active.add(job.collapseId);
      void this.#run(job).then(result => {
        queue.active.delete(job.collapseId);
        job.settle(result);
        this.#pump(deviceId, queue);
      });
    }
    if (!queue.active.size && !queue.pending.length && this.#devices.get(deviceId) === queue) this.#devices.delete(deviceId);
  }

  async #run(job: DispatchJob<TResult>): Promise<TResult | ApnsDispatchFailure> {
    try {
      return await job.run();
    } catch {
      // Exceptions from delivery preparation can contain a notification or credentials.
      console.warn("APNs dispatch failed while preparing or recording a delivery.");
      return { ok: false, reason: "ApnsDispatchFailed" };
    }
  }

  discardDevice(deviceId: string): void {
    const queue = this.#devices.get(deviceId);
    if (!queue) return;
    for (const job of queue.pending.splice(0)) job.settle({ ok: false, reason: "DispatchSuppressed" });
    // A re-registered device must still serialize against its in-flight collapse IDs.
    if (!queue.active.size) this.#devices.delete(deviceId);
  }

  discardAll(): void {
    for (const id of this.#devices.keys()) this.discardDevice(id);
  }

  close(): void {
    this.#closed = true;
    this.discardAll();
  }
}
