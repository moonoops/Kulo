import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { redactSensitiveText } from "@kulo/protocol";
import { atomicReplaceFile, writePrivateJsonAtomic } from "./platform-fs.js";

const SECRET_KEY_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTHORIZATION)/i;

export class EnvSecretCache {
  #keys: string[] = [];
  #entries: Array<[string, string]> = [];
  #values: string[] = [];
  #checked = false;
  invalidate(): void { this.#checked = false; }
  get(): readonly string[] {
    if (!this.#checked) {
      this.#checked = true;
      queueMicrotask(() => { this.#checked = false; });
      const keys = Object.keys(process.env);
      const same = keys.length === this.#keys.length && keys.every((k, i) => k === this.#keys[i]) &&
        this.#entries.every(([n, v]) => process.env[n] === v);
      if (!same) {
        const entries: Array<[string, string]> = [], seen = new Set<string>();
        for (const name of keys) {
          const val = SECRET_KEY_RE.test(name) ? process.env[name] : undefined;
          if (val && val.length >= 4) { entries.push([name, val]); seen.add(val); }
        }
        this.#keys = keys; this.#entries = entries; this.#values = [...seen];
      }
    }
    return this.#values;
  }
}

export function redactWithKnownSecrets(value: string, ephemeral: Iterable<string>, envSecrets: readonly string[]): string {
  let safe = redactSensitiveText(value);
  for (const s of ephemeral) if (s && safe.includes(s)) safe = safe.replaceAll(s, "[REDACTED]");
  for (const s of envSecrets) if (safe.includes(s)) safe = safe.replaceAll(s, "[REDACTED]");
  return safe;
}

interface Slot<T> {
  readonly runId: string; readonly file: string;
  timer?: NodeJS.Timeout; pending?: T; inFlight: boolean; chain: Promise<void>;
}

/** Per-runId serialized atomic receipt persister with debounced streaming coalescing. */
export class RunReceiptPersister<T extends { fingerprint: string; run: { id: string } }> {
  readonly #slots = new Map<string, Slot<T>>();
  constructor(private readonly rootDir: string, private readonly hash: (v: string) => string, private readonly onError: (e: Error) => void) {}

  writeSyncIfIdle(stored: T): void {
    if (stored.fingerprint === "probe") return;
    const slot = this.#slots.get(stored.run.id);
    if (slot?.inFlight) { void this.flush(stored); return; }
    if (slot) { if (slot.timer) clearTimeout(slot.timer); this.#slots.delete(stored.run.id); }
    writePrivateJsonAtomic(slot?.file ?? path.join(this.rootDir, `${this.hash(stored.run.id)}.json`), stored, { pretty: false, fsync: false });
  }

  schedule(stored: T, debounceMs = 250): void { void this.#enqueue(stored, debounceMs); }
  flush(stored: T): Promise<void> { return this.#enqueue(stored); }
  whenIdle(runId: string): Promise<void> { return this.#slots.get(runId)?.chain ?? Promise.resolve(); }

  async flushAll(): Promise<void> {
    while (this.#slots.size > 0) {
      const chains: Array<Promise<void>> = [];
      for (const s of [...this.#slots.values()]) {
        if (s.timer) { clearTimeout(s.timer); s.timer = undefined; }
        if (s.pending) chains.push(this.#kick(s));
        else if (s.inFlight) chains.push(s.chain);
        else this.#slots.delete(s.runId);
      }
      if (!chains.length) break;
      await Promise.allSettled(chains);
    }
  }

  #enqueue(stored: T, debounceMs?: number): Promise<void> {
    if (stored.fingerprint === "probe") return Promise.resolve();
    const id = stored.run.id;
    let slot = this.#slots.get(id);
    if (!slot) this.#slots.set(id, (slot = { runId: id, file: path.join(this.rootDir, `${this.hash(id)}.json`), inFlight: false, chain: Promise.resolve() }));
    slot.pending = stored;
    if (debounceMs !== undefined) {
      if (!slot.timer && !slot.inFlight) {
        slot.timer = setTimeout(() => { slot!.timer = undefined; void this.#kick(slot!); }, debounceMs);
        slot.timer.unref();
      }
      return slot.chain;
    }
    if (slot.timer) { clearTimeout(slot.timer); slot.timer = undefined; }
    return this.#kick(slot);
  }

  #kick(slot: Slot<T>): Promise<void> {
    if (slot.inFlight || !slot.pending) return slot.chain;
    slot.inFlight = true;
    const run = async () => {
      try {
        while (slot.pending) {
          const target = slot.pending; slot.pending = undefined;
          const temp = `${slot.file}.${randomUUID()}.tmp`;
          try { await fs.promises.writeFile(temp, JSON.stringify(target), { mode: 0o600 }); await atomicReplaceFile(temp, slot.file); }
          catch (err) { await fs.promises.unlink(temp).catch(() => {}); this.onError(err instanceof Error ? err : new Error("Receipt persistence failed")); }
        }
      } finally { slot.inFlight = false; if (!slot.timer && !slot.pending) this.#slots.delete(slot.runId); }
    };
    return (slot.chain = slot.chain.then(run, run));
  }
}
