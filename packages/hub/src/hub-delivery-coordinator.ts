import type { Context as Ctx } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import * as DR from "./delivery-receipts.js";
import { KuloStateDoc, ownRecordValue } from "./state.js";

export class KeyedSerialQueue {
  readonly #q = new Map<string, Promise<unknown>>();
  enqueue<T>(k: string, op: () => Promise<T>): Promise<T> {
    const cur = (this.#q.get(k) ?? Promise.resolve()).catch(() => {}).then(op);
    this.#q.set(k, cur);
    const done = () => void (this.#q.get(k) === cur && this.#q.delete(k));
    void cur.then(done, done);
    return cur;
  }
  async drain() { while (this.#q.size) await Promise.allSettled([...this.#q.values()]); }
}

export class HubDeliveryCoordinator {
  readonly #h: Harness;
  readonly #del = new KeyedSerialQueue();
  readonly #chat = new KeyedSerialQueue();
  readonly #tk = new KeyedSerialQueue();
  #closing = false;
  constructor(h: Harness) { this.#h = h; }
  queueChat<T>(id: string, op: () => Promise<T>) { return this.#chat.enqueue(id, op); }
  queueTicket<T>(id: string, op: () => Promise<T>) { return this.#tk.enqueue(id, op); }
  async deliveryReceipt(i: DR.DeliveryIntent, ctx: Ctx): Promise<Readonly<DR.DeliveryReceipt> | undefined> {
    const r = await this.#h.snapshot(DR.DeliveryReceiptDoc, i.key, ctx);
    DR.assertDeliveryIntent(r, i);
    if (r) return r;
    const old = await this.#h.snapshot(DR.DeliveryReceiptDoc, i.legacyKey, ctx);
    if (!old) return;
    DR.assertDeliveryIntent(old, { ...i, fingerprint: i.legacyFingerprint });
    if (old.phase === "empty") return;
    await this.#h.commit((tx) => DR.writeDeliveryReceipt(tx, i, old.ack as DR.DeliveryAck, old.phase, old.continuation), ctx);
    return { ...old, fingerprint: i.fingerprint };
  }
  async withDelivery<T>(
    i: DR.DeliveryIntent | undefined, ctx: Ctx,
    op: (r?: Readonly<DR.DeliveryReceipt>) => Promise<T>, replay: (r: Readonly<DR.DeliveryReceipt>) => Promise<T>,
  ): Promise<T> {
    if (!i) return op();
    if (this.#closing) throw new Error("KuloHub is closing and cannot admit new deliveries.");
    return this.#del.enqueue(i.key, async () => {
      const r = await this.deliveryReceipt(i, ctx);
      if (r && r.phase !== "empty") i.replayed = true;
      if (r?.phase === "complete") return replay(r);
      if (!r || r.phase === "empty") {
        const st = await this.#h.snapshot(KuloStateDoc, ctx);
        if (ownRecordValue(st?.processedCommands, i.id) || ownRecordValue(st?.commandIndex, i.id)) DR.legacyDeliveryConflict();
        for (const [k, c] of Object.entries(st?.processedCommands ?? {})) {
          if (c.action === "chat.send" && k === `req:${c.ticketId}:${i.id}` && (i.action !== "chat.send" || i.topicId !== c.ticketId)) DR.legacyDeliveryConflict();
        }
      }
      return op(r);
    });
  }
  async close() {
    this.#closing = true;
    for (const q of [this.#del, this.#chat, this.#tk]) await q.drain();
  }
}
