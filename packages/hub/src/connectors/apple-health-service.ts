import type { Readable } from "node:stream";
import {
  AppleHealthOwnerConfigSchema, AppleHealthOwnerConfigUpdateSchema,
  type AppleHealthOwnerConfig, type AppleHealthOwnerConfigUpdate, type AppleHealthSyncBatch,
} from "@kulo/protocol";
import { defaultAppleHealthConfig } from "../assistant-state.js";
import { AppleHealthImportManager, type AppleHealthImportLimits } from "./apple-health-import.js";
import {
  APPLE_HEALTH_EXPORT_SOURCE_ID, AppleHealthStore, AppleHealthStoreError,
  type AppleHealthQueryAction, type AppleHealthQueryOptions,
} from "./apple-health-store.js";

export interface AppleHealthServiceOptions {
  stateDir: string;
  identityDir: string;
  getIdentityDir?: () => string;
  canWrite: () => boolean;
  saveConfig: (config: AppleHealthOwnerConfig) => Promise<void>;
  importLimits?: Partial<AppleHealthImportLimits>;
}

export class AppleHealthService {
  readonly store: AppleHealthStore;
  readonly #imports: AppleHealthImportManager;
  readonly #options: AppleHealthServiceOptions;
  #config = defaultAppleHealthConfig();
  #configWrites: Promise<void> = Promise.resolve();
  #timer?: ReturnType<typeof setInterval>;
  #erasure?: Promise<void>;
  #closed = false;

  constructor(options: AppleHealthServiceOptions) {
    this.#options = options;
    this.store = new AppleHealthStore(options.stateDir);
    this.#imports = new AppleHealthImportManager({
      stateDir: options.stateDir, identityDir: options.identityDir, getIdentityDir: options.getIdentityDir,
      limits: options.importLimits,
      getClearState: () => this.store.getClearState(),
      publish: (path, epoch, signal) => this.store.publishImport(path, epoch, () => this.#ingestPolicy(), signal),
    });
  }

  async start(persistedConfig?: AppleHealthOwnerConfig): Promise<void> {
    this.#config = AppleHealthOwnerConfigSchema.parse(persistedConfig ?? defaultAppleHealthConfig());
    await this.#imports.start();
    await this.store.prune(this.#config.retentionDays);
    this.#timer = setInterval(() => {
      if (this.#closed || this.#erasure || !this.#options.canWrite()) return;
      void this.store.prune(this.#config.retentionDays).catch(() => console.warn("[AppleHealth] Retention pruning failed"));
    }, 24 * 60 * 60 * 1000);
    this.#timer.unref();
  }

  setOnWrite(hook: (() => void) | undefined): void {
    this.store.setOnWrite(hook);
  }

  getClusterMeta() {
    return this.store.getClusterMeta();
  }

  getConfig(): AppleHealthOwnerConfig {
    return structuredClone(this.#config);
  }

  getStatus() {
    const status = this.store.getStatus(this.getConfig());
    const importJob = this.#imports.latest();
    return importJob ? { ...status, importJob } : status;
  }

  getCoverage() {
    return this.store.getCoverage(this.#config.allowedCategories);
  }

  getSyncState(sourceDeviceId: string) {
    return this.store.getSyncState(sourceDeviceId, this.getConfig());
  }

  updateConfig(update: AppleHealthOwnerConfigUpdate): Promise<AppleHealthOwnerConfig> {
    const patch = AppleHealthOwnerConfigUpdateSchema.parse(update);
    const write = this.#configWrites.then(async () => {
      this.#assertWritable();
      const previous = this.#config;
      const next = { ...previous, ...patch };
      next.allowedCategories = [...new Set(next.allowedCategories)];
      await this.#options.saveConfig(next);
      this.#config = next;
      if (next.retentionDays !== previous.retentionDays) await this.store.prune(next.retentionDays);
      return this.getConfig();
    });
    this.#configWrites = write.then(() => undefined, () => undefined);
    return write;
  }

  query(action: AppleHealthQueryAction, options: AppleHealthQueryOptions = {}) {
    return this.store.query(action, options, this.#config.allowedCategories);
  }

  ingest(sourceDeviceId: string, batch: AppleHealthSyncBatch, assertPairing?: () => void) {
    return this.store.ingest(sourceDeviceId, batch, () => {
      assertPairing?.();
      return this.#ingestPolicy();
    });
  }

  startUpload(stream: Readable, filename?: string) {
    this.#ingestPolicy();
    return this.#imports.upload(stream, filename);
  }

  startLocalImport(filePath: string) {
    this.#ingestPolicy();
    return this.#imports.local(filePath);
  }

  getImportJob(id: string) {
    return this.#imports.get(id);
  }

  async clearAll(expectedClearEpoch?: number) {
    this.#assertWritable();
    const { clearEpoch, clearedAt } = this.store.getClearState();
    // A stale confirmation must also leave any current import running.
    if (expectedClearEpoch !== undefined && clearEpoch !== expectedClearEpoch) {
      throw new AppleHealthStoreError(409, { error: "clear_epoch_mismatch", currentClearEpoch: clearEpoch, clearedAt,
        message: "Health data was cleared. Refresh status before clearing again." });
    }
    return this.#cancelImportsAndErase(() => this.store.clearAll(expectedClearEpoch));
  }

  async deleteSource(sourceDeviceId: string) {
    this.#assertWritable();
    if (sourceDeviceId === APPLE_HEALTH_EXPORT_SOURCE_ID) {
      return this.#cancelImportsAndErase(() => this.store.deleteSource(sourceDeviceId));
    }
    return this.store.deleteSource(sourceDeviceId);
  }

  async #cancelImportsAndErase<T>(erase: () => Promise<T>): Promise<T> {
    // Revoke the worker immediately. Once the writer drains, commit the privacy floor even
    // if removing an unrelated staging file fails. Success acknowledges both operations.
    const work = Promise.allSettled([this.#imports.cancelAll(), erase()] as const);
    this.#erasure = work.then(() => undefined);
    try {
      const [cleanup, write] = await work;
      if (write.status === "rejected") throw write.reason;
      if (cleanup.status === "rejected") throw cleanup.reason;
      return write.value;
    } finally {
      this.#erasure = undefined;
    }
  }

  #assertWritable(): void {
    if (this.#closed || !this.#options.canWrite()) {
      throw new AppleHealthStoreError(503, { error: "health_unavailable", message: "The Hub cannot currently modify health data." });
    }
    if (this.#erasure) throw new AppleHealthStoreError(409, { error: "health_clear_in_progress" });
  }

  #ingestPolicy(): AppleHealthOwnerConfig {
    this.#assertWritable();
    if (!this.#config.enabled) throw new AppleHealthStoreError(409, { error: "health_source_disabled" });
    return this.#config;
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#timer);
    try {
      await this.#erasure;
      await this.#imports.close();
      await this.#configWrites;
    } finally {
      await this.store.close();
    }
  }
}
