import { createHash } from "node:crypto";
import path from "node:path";
import { isRecord } from "./core/validation.js";
import { readPushJson, writePushJson } from "./push-vault-store.js";

// A reserved event may have reached Telegram even if we never received a reply.
// Never retry it on restart. Only opaque keys and expiry times go to disk.
export class TelegramReceipts {
  readonly #path: string;
  constructor(stateDir: string) { this.#path = path.join(stateDir, "telegram-receipts.json"); }
  reserve(keys: string[], now: number, ttl: number) {
    const invalid = () => new Error("Invalid Telegram delivery receipts.");
    const doc = readPushJson(this.#path, invalid) ?? {};
    if (!isRecord(doc)) throw invalid();
    const live = new Map<string, number>();
    for (const [k, v] of Object.entries(doc)) {
      if (!/^[a-f0-9]{64}$/.test(k) || typeof v !== "number" || !Number.isSafeInteger(v)) throw invalid();
      if (v >= now) live.set(k, v);
    }
    const hashes = keys.map(k => createHash("sha256").update(k).digest("hex"));
    if (hashes.some(key => live.has(key))) return false;
    if (live.size + hashes.length > 8192) throw new Error("Telegram delivery receipt limit reached.");
    for (const hash of hashes) live.set(hash, now + ttl);
    writePushJson(this.#path, Object.fromEntries(live));
    return true;
  }
}
