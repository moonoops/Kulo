import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type ConnectionVaultKeyStore, systemKeyStore } from "./connection-vault.js";
import { writePrivateVaultFile } from "./connection-vault-errors.js";
import { KuloHttpError } from "./core/errors.js";
import { registerDataKey } from "./core/protected-sqlite.js";
import { createArchive, unpackArchive } from "./data-archive.js";
import { DataLockedError, discardKeys, KEY_RECORD, KeyExport, keyLabel, openDataKeys, stageKeyRecord, type OpenKeys } from "./data-key.js";
import { DataSwap } from "./data-swap.js";

export interface DataProtectionOptions {
  keyStore?: ConnectionVaultKeyStore;
  unlock?: (failed: boolean) => Promise<"retry" | "reset" | Buffer | undefined>;
}
export interface DataRestart {
  close(): Promise<void>;
  start(): Promise<unknown>;
  onSettled?(): void;
  onFailure?(error: Error): void;
}
type Transfer = { stage: string; principal: string; ticket: string; expires: number; sameData: boolean; latestScope?: string };
const installs = new Map<string, Transfer>();
const busy = () => new KuloHttpError(409, "data_busy", "有其他数据操作正在进行，请稍后再试。");
const remove = (file: string) => fs.rmSync(file, { force: true, recursive: true });

export class DataProtection {
  readonly generation?: string;
  #working = false;
  #timer?: NodeJS.Timeout;
  #pending?: Transfer;
  #leaving?: Transfer;
  #closingWrites = 0;
  #closed = false;
  #controller = new AbortController();
  #release: () => void;
  readonly #exports: KeyExport;
  private constructor(
    readonly files: DataSwap, private store: ConnectionVaultKeyStore, private keys: OpenKeys,
    readonly restored: boolean, private resetting: boolean, readonly latestScope?: string,
  ) {
    this.generation = files.receipt();
    this.#release = registerDataKey(files.dir, keys.data);
    this.#exports = new KeyExport(files.dir, store, keys);
  }

  static async open(dir: string, option?: true | DataProtectionOptions) {
    if (!option && !fs.existsSync(path.join(dir, KEY_RECORD)) && !fs.existsSync(path.join(dir, ".secure/data-swap"))) return;
    const opts = option === true ? {} : option;
    const store = opts?.keyStore ?? systemKeyStore(dir);
    const files = new DataSwap(dir);
    files.rollback();
    const transfer = installs.get(dir);
    files.clearScratch(transfer?.stage);
    if (transfer) {
      installs.delete(dir);
      try { files.install(transfer.stage, transfer.ticket); }
      finally { remove(transfer.stage); }
    }
    let uploaded: Buffer | undefined, reset = false;
    try {
      for (;;) {
        let keys: OpenKeys;
        try {
          keys = await openDataKeys(dir, store, uploaded);
        } catch (error) {
          if (!(error instanceof DataLockedError) || transfer || reset || !opts?.unlock) throw error;
          const answer = await opts.unlock(!!uploaded);
          if (!answer) throw error;
          uploaded?.fill(0);
          uploaded = Buffer.isBuffer(answer) ? answer : undefined;
          if (answer === "reset") {
            files.install();
            reset = true;
          }
          continue;
        }
        return new DataProtection(files, store, keys, !!transfer, reset, transfer?.latestScope);
      }
    } catch (err) {
      if (reset || transfer) files.rollback();
      throw err;
    } finally { uploaded?.fill(0); }
  }

  ready() {
    if (this.resetting) {
      this.files.finish();
      this.resetting = false;
    }
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#controller.abort();
    this.#exports.cancel();
    discardKeys(this.keys);
    this.#release();
    this.cancelRestore();
    if (this.resetting) this.files.rollback();
  }
  get awaitingCommit() { return this.restored && fs.existsSync(this.files.journal); }
  status() {
    return { saved: this.keys.saved, version: keyLabel(this.keys.recovery), restored: this.generation };
  }
  async exclusive<T>(work: () => Promise<T>) {
    if (this.#working || this.#closed) throw busy();
    this.#working = true;
    try { return await work(); }
    finally { this.#working = false; }
  }
  beginKey(principal: string, rotate: boolean, expectedVersion: string) {
    if (expectedVersion !== this.status().version) throw new KuloHttpError(409, "key_state_changed", "其他设备已更换密钥，请重新打开。");
    if (this.#pending) throw busy();
    return this.#exports.start(principal, rotate);
  }
  async confirmKey(principal: string, bytes: Buffer) {
    await this.#exports.commit(principal, bytes);
    return this.status();
  }
  cancelKey(principal: string) { this.#exports.cancel(principal); }
  async backup(version: string, signal: AbortSignal) {
    if (!this.keys.saved || version !== this.status().version) throw new KuloHttpError(409, "key_required", "请先保存当前密钥文件。");
    const stage = this.files.scratch();
    try {
      const file = await createArchive(this.files.dir, stage, this.keys, AbortSignal.any([signal, this.#controller.signal]));
      return { file, dispose: () => remove(stage) };
    } catch (err) {
      remove(stage);
      throw err;
    }
  }
  cancelRestore(principal?: string, ticket?: string) {
    const pending = this.#pending;
    if (!pending || (principal && pending.principal !== principal) || (ticket && pending.ticket !== ticket)) return;
    this.#pending = undefined;
    clearTimeout(this.#timer);
    remove(pending.stage);
  }
  async verify(principal: string, receive: (file: string) => Promise<Buffer>) {
    if (this.#exports.pending) throw busy();
    this.cancelRestore(principal);
    if (this.#pending) throw busy();
    const stage = this.files.scratch();
    const filename = path.join(stage, "import.kulobackup");
    try {
      const fileKey = await receive(filename);
      const root = path.join(stage, "new");
      let keys: OpenKeys, sameData: boolean;
      try { keys = await unpackArchive(filename, root, fileKey); }
      finally { fileKey.fill(0); }
      try {
        sameData = keys.data.equals(this.keys.data);
        fs.unlinkSync(filename);
        const record = await stageKeyRecord(this.files.dir, keys, this.store, true);
        writePrivateVaultFile(path.join(root, KEY_RECORD), record, true);
      } finally { discardKeys(keys); }
      this.#controller.signal.throwIfAborted();
      const ticket = randomUUID(), ttl = 10 * 60_000;
      this.#pending = { stage, ticket, principal, sameData, expires: Date.now() + ttl };
      this.#timer = setTimeout(() => this.cancelRestore(principal, ticket), ttl);
      this.#timer.unref();
      return { ticket };
    } catch (error) { remove(stage); throw error; }
  }
  // Detach only the specific validated snapshot. The next Hub performs its swap
  // while holding the state-owner lock, prior to opening any SQLite connection.
  takeRestore(principal: string, ticket: string) {
    const target = this.#pending;
    if (!target || target.principal !== principal || ticket !== target.ticket || target.expires <= Date.now()) {
      throw new KuloHttpError(409, "expired_restore", "文件已更改或验证已过期，请重新选择文件。");
    }
    clearTimeout(this.#timer);
    this.#pending = undefined;
    return target;
  }
  // A proof stays in this process for this swap only. An uploaded archive
  // cannot vouch for its own freshness. Key rotation preserves the data key.
  async captureLatestScope(read: () => Promise<string>) {
    if (!this.#leaving?.sameData) return;
    const before = this.#closingWrites;
    const scope = await read();
    if (this.#closingWrites === before) this.#leaving.latestScope = scope;
  }
  invalidateLatestScope() {
    if (!this.#leaving) return;
    this.#closingWrites++;
    delete this.#leaving.latestScope;
  }
  async restart(target: Transfer, host: DataRestart) {
    const { dir } = this.files;
    try {
      this.#leaving = target;
      try { await host.close(); }
      finally { this.#leaving = undefined; }
      installs.set(dir, target);
      try {
        await host.start();
      } catch {
        // Failed start leaves an uncommitted journal for the next owner's rollback.
        installs.delete(dir);
        await host.start();
        return;
      }
      if (installs.has(dir) || this.files.receipt() !== target.ticket) throw new Error("未能确认数据恢复状态。");
      this.files.finish();
    } catch {
      const failure = new Error("Kulo 未能完成数据恢复，请重新启动。");
      if (host.onFailure) host.onFailure(failure);
      else console.error(failure.message);
    } finally {
      installs.delete(dir);
      try { remove(target.stage); } finally { host.onSettled?.(); }
    }
  }
}
