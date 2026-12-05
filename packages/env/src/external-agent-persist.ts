import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { redactSensitiveText } from "@kulo/protocol";

const ENV_SECRET_KEY_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTHORIZATION)/i;
const DEFAULT_DEBOUNCE_MS = 250;

export class EnvSecretCache {
  #keys: string[] = [];
  #entries: Array<[string, string]> = [];
  #values: string[] = [];
  #checkedInTick = false;

  invalidate(): void {
    this.#checkedInTick = false;
  }

  get(): readonly string[] {
    if (!this.#checkedInTick) {
      this.#checkedInTick = true;
      queueMicrotask(() => {
        this.#checkedInTick = false;
      });
      this.#refreshIfChanged();
    }
    return this.#values;
  }

  #refreshIfChanged(): void {
    const keys = Object.keys(process.env);
    let unchanged = keys.length === this.#keys.length;
    if (unchanged) {
      for (let i = 0; i < keys.length; i++) {
        if (keys[i] !== this.#keys[i]) {
          unchanged = false;
          break;
        }
      }
    }
    if (unchanged) {
      for (const [name, cachedVal] of this.#entries) {
        if (process.env[name] !== cachedVal) {
          unchanged = false;
          break;
        }
      }
    }
    if (unchanged) return;

    const entries: Array<[string, string]> = [];
    const seen = new Set<string>();
    for (const name of keys) {
      if (!ENV_SECRET_KEY_RE.test(name)) continue;
      const secret = process.env[name];
      if (!secret || secret.length < 4) continue;
      entries.push([name, secret]);
      seen.add(secret);
    }
    this.#keys = keys;
    this.#entries = entries;
    this.#values = [...seen];
  }
}

export function redactWithKnownSecrets(
  value: string,
  ephemeralSecrets: Iterable<string>,
  envSecrets: readonly string[],
): string {
  let safe = redactSensitiveText(value);
  for (const secret of ephemeralSecrets) {
    if (secret && safe.includes(secret)) safe = safe.replaceAll(secret, "[REDACTED]");
  }
  for (const secret of envSecrets) {
    if (safe.includes(secret)) safe = safe.replaceAll(secret, "[REDACTED]");
  }
  return safe;
}

interface PersistSlot<T> {
  readonly runId: string;
  readonly file: string;
  timer?: NodeJS.Timeout;
  pending?: T;
  inFlight: boolean;
  chain: Promise<void>;
}

/**
 * Per-runId serialized atomic receipt persister.
 * Coalesces rapid streaming deltas via a debounce timer and guarantees that an
 * in-flight async rename can never overwrite a subsequent terminal snapshot.
 */
export class RunReceiptPersister<T extends { fingerprint: string; run: { id: string } }> {
  readonly #rootDir: string;
  readonly #hash: (value: string) => string;
  readonly #onError: (error: Error) => void;
  readonly #slots = new Map<string, PersistSlot<T>>();

  constructor(rootDir: string, hashFn: (value: string) => string, onError: (error: Error) => void) {
    this.#rootDir = rootDir;
    this.#hash = hashFn;
    this.#onError = onError;
  }

  writeSyncIfIdle(stored: T): void {
    if (stored.fingerprint === "probe") return;
    const slot = this.#slots.get(stored.run.id);
    if (slot?.inFlight) {
      void this.flush(stored);
      return;
    }
    if (slot) {
      if (slot.timer) {
        clearTimeout(slot.timer);
        slot.timer = undefined;
      }
      slot.pending = undefined;
      this.#slots.delete(stored.run.id);
    }
    const file = slot?.file ?? this.#fileFor(stored.run.id);
    const temp = `${file}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(stored), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  schedule(stored: T, debounceMs = DEFAULT_DEBOUNCE_MS): void {
    if (stored.fingerprint === "probe") return;
    const slot = this.#slot(stored.run.id);
    slot.pending = stored;
    if (!slot.timer && !slot.inFlight) {
      slot.timer = setTimeout(() => {
        slot.timer = undefined;
        void this.#kick(slot);
      }, debounceMs);
      slot.timer.unref();
    }
  }

  flush(stored: T): Promise<void> {
    if (stored.fingerprint === "probe") return Promise.resolve();
    const slot = this.#slot(stored.run.id);
    if (slot.timer) {
      clearTimeout(slot.timer);
      slot.timer = undefined;
    }
    slot.pending = stored;
    return this.#kick(slot);
  }

  whenIdle(runId: string): Promise<void> {
    const slot = this.#slots.get(runId);
    return slot ? slot.chain : Promise.resolve();
  }

  async flushAll(): Promise<void> {
    while (this.#slots.size > 0) {
      const chains: Array<Promise<void>> = [];
      for (const slot of [...this.#slots.values()]) {
        if (slot.timer) {
          clearTimeout(slot.timer);
          slot.timer = undefined;
        }
        if (slot.pending) {
          chains.push(this.#kick(slot));
        } else if (slot.inFlight) {
          chains.push(slot.chain);
        } else {
          this.#slots.delete(slot.runId);
        }
      }
      if (chains.length === 0) break;
      await Promise.allSettled(chains);
    }
  }

  #fileFor(runId: string): string {
    return path.join(this.#rootDir, `${this.#hash(runId)}.json`);
  }

  #slot(runId: string): PersistSlot<T> {
    let slot = this.#slots.get(runId);
    if (!slot) {
      slot = { runId, file: this.#fileFor(runId), inFlight: false, chain: Promise.resolve() };
      this.#slots.set(runId, slot);
    }
    return slot;
  }

  #kick(slot: PersistSlot<T>): Promise<void> {
    if (slot.inFlight || !slot.pending) return slot.chain;
    slot.inFlight = true;
    const run = async () => {
      try {
        while (slot.pending) {
          const target = slot.pending;
          slot.pending = undefined;
          const payload = JSON.stringify(target);
          const temp = `${slot.file}.${randomUUID()}.tmp`;
          try {
            await fs.promises.writeFile(temp, payload, { mode: 0o600 });
            await fs.promises.rename(temp, slot.file);
          } catch (error) {
            await fs.promises.unlink(temp).catch(() => {});
            this.#onError(error instanceof Error ? error : new Error("External receipt persistence failed"));
          }
        }
      } finally {
        slot.inFlight = false;
        if (!slot.timer && !slot.pending) {
          this.#slots.delete(slot.runId);
        }
      }
    };
    slot.chain = slot.chain.then(run, run);
    return slot.chain;
  }
}
