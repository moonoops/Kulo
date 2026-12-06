import type { RawData, WebSocket } from "ws";
import * as P from "@kulo/protocol";
import { isOpenWs, rawWsToBuffer } from "./rpc-channel.js";

const ACK_FRAMES = 16, ACK_BYTES = 64 * 1024, ACK_MS = 400;
export interface SequencedFrame { seq: number; payload: Buffer; }
export interface MuxStreamEntry<TMeta> {
  readonly streamId: number; buffer?: StreamResumeBuffer; acknowledgedTxSeq: number; ackTimer?: NodeJS.Timeout; meta: TMeta;
}

export class StreamResumeBuffer {
  txSeq = 0; rxSeq = 0; unackedBytes = 0;
  readonly #unacked: SequencedFrame[] = [];
  #rxFrames = 0; #rxBytes = 0; #lastAckedRxSeq = 0;

  enqueueOutgoing(chunk: Buffer, deviceUnacked: number, maxStream = P.STREAM_UNACKED_MAX_BYTES, maxDevice = P.DEVICE_UNACKED_MAX_BYTES) {
    const payload = Buffer.from(chunk);
    if (this.unackedBytes + payload.byteLength > maxStream) return { ok: false as const, reason: "stream_limit" as const };
    if (deviceUnacked + payload.byteLength > maxDevice) return { ok: false as const, reason: "device_limit" as const };
    const seq = ++this.txSeq;
    this.#unacked.push({ seq, payload }); this.unackedBytes += payload.byteLength;
    return { ok: true as const, seq, payload };
  }

  ackOutgoing(peerRxSeq: number): number {
    if (!Number.isSafeInteger(peerRxSeq) || peerRxSeq <= 0) return 0;
    let freed = 0;
    while (this.#unacked.length > 0 && this.#unacked[0]!.seq <= peerRxSeq) freed += this.#unacked.shift()!.payload.byteLength;
    this.unackedBytes = Math.max(0, this.unackedBytes - freed);
    return freed;
  }

  replayFrom(peerRxSeq: number): { freedBytes: number; frames: SequencedFrame[] } {
    return { freedBytes: this.ackOutgoing(peerRxSeq), frames: this.#unacked.map(({ seq, payload }) => ({ seq, payload })) };
  }

  acceptIncoming(seq: number, payload: Buffer) {
    if (!Number.isSafeInteger(seq) || seq < 1) return { status: "gap" as const };
    if (seq <= this.rxSeq) return { status: "duplicate" as const };
    if (seq !== this.rxSeq + 1) return { status: "gap" as const };
    this.rxSeq = seq; this.#rxFrames += 1; this.#rxBytes += payload.byteLength;
    return { status: "deliver" as const, payload, shouldAckNow: this.#rxFrames >= ACK_FRAMES || this.#rxBytes >= ACK_BYTES };
  }

  needsAck(): boolean { return this.rxSeq > this.#lastAckedRxSeq; }
  markAckSent(): void { this.#lastAckedRxSeq = this.rxSeq; this.#rxFrames = 0; this.#rxBytes = 0; }
  clear(): number { const f = this.unackedBytes; this.#unacked.length = 0; this.unackedBytes = 0; return f; }
}

export class WsStreamMux<TMeta> {
  readonly streams = new Map<number, MuxStreamEntry<TMeta>>();
  unackedTotalBytes = 0;

  register(streamId: number, sequenced: boolean, meta: TMeta): MuxStreamEntry<TMeta> {
    const e: MuxStreamEntry<TMeta> = { streamId, ...(sequenced ? { buffer: new StreamResumeBuffer() } : {}), acknowledgedTxSeq: 0, meta };
    this.streams.set(streamId, e);
    return e;
  }

  activeStates(): P.StreamResumeState[] {
    return [...this.streams.values()].flatMap((e) => (e.buffer ? [{ streamId: e.streamId, rxSeq: e.buffer.rxSeq }] : []));
  }

  handleBinary(raw: RawData, sequenced: boolean, h: {
    canDeliver: (e: MuxStreamEntry<TMeta>) => boolean; deliver: (e: MuxStreamEntry<TMeta>, payload: Buffer) => void;
    sendAck: (streamId: number, rxSeq: number) => boolean; onGap: (e: MuxStreamEntry<TMeta>) => void;
  }): void {
    try {
      const buf = rawWsToBuffer(raw);
      if (!sequenced) {
        const { streamId, payload } = P.decodeStreamChunk(buf), e = this.streams.get(streamId);
        if (e && h.canDeliver(e)) h.deliver(e, payload);
        return;
      }
      const { streamId, seq, payload } = P.decodeSequencedStreamChunk(buf), e = this.streams.get(streamId);
      if (!e?.buffer || !h.canDeliver(e)) return;
      const res = e.buffer.acceptIncoming(seq, payload);
      if (res.status === "gap") { h.onGap(e); return; }
      if (res.status !== "deliver") return;
      h.deliver(e, res.payload);
      const flush = () => {
        if (e.ackTimer) { clearTimeout(e.ackTimer); e.ackTimer = undefined; }
        if (e.buffer?.needsAck() && this.streams.get(streamId)?.buffer === e.buffer && h.sendAck(streamId, e.buffer.rxSeq)) e.buffer.markAckSent();
      };
      if (res.shouldAckNow) flush();
      else if (!e.ackTimer) e.ackTimer = setTimeout(flush, ACK_MS).unref();
    } catch { /* ignore malformed binary frame */ }
  }

  sendChunk(streamId: number, chunk: Buffer, sequenced: boolean, ws: WebSocket | null | undefined, h: { onLimit: () => void; onDisconnected?: () => void }): void {
    const e = this.streams.get(streamId);
    if (!e) return;
    if (sequenced && e.buffer) {
      const r = e.buffer.enqueueOutgoing(chunk, this.unackedTotalBytes);
      if (!r.ok) { h.onLimit(); return; }
      this.unackedTotalBytes += r.payload.byteLength;
      if (isOpenWs(ws)) ws.send(P.encodeSequencedStreamChunk(streamId, r.seq, r.payload));
      else h.onDisconnected?.();
    } else if (isOpenWs(ws)) ws.send(P.encodeStreamChunk(streamId, chunk));
  }

  ackOutgoing(streamId: number, peerRxSeq: number, strict = false): void {
    const e = this.streams.get(streamId);
    if (!e?.buffer || !Number.isSafeInteger(peerRxSeq)) return;
    if (strict && (peerRxSeq <= e.acknowledgedTxSeq || peerRxSeq > e.buffer.txSeq)) return;
    e.acknowledgedTxSeq = Math.max(e.acknowledgedTxSeq, peerRxSeq);
    this.unackedTotalBytes = Math.max(0, this.unackedTotalBytes - e.buffer.ackOutgoing(peerRxSeq));
  }

  replay(streamId: number, peerRxSeq: number, ws: WebSocket | null | undefined): MuxStreamEntry<TMeta> | undefined {
    const e = this.streams.get(streamId);
    if (!e?.buffer) return undefined;
    const { freedBytes, frames } = e.buffer.replayFrom(peerRxSeq);
    e.acknowledgedTxSeq = peerRxSeq;
    this.unackedTotalBytes = Math.max(0, this.unackedTotalBytes - freedBytes);
    for (const f of frames) if (isOpenWs(ws)) ws.send(P.encodeSequencedStreamChunk(streamId, f.seq, f.payload));
    return e;
  }

  releaseBuffer(streamId: number): void {
    const e = this.streams.get(streamId);
    if (!e) return;
    if (e.ackTimer) { clearTimeout(e.ackTimer); e.ackTimer = undefined; }
    if (e.buffer) { this.unackedTotalBytes = Math.max(0, this.unackedTotalBytes - e.buffer.clear()); e.buffer = undefined; }
  }

  remove(streamId: number): MuxStreamEntry<TMeta> | undefined {
    const e = this.streams.get(streamId);
    if (!e) return undefined;
    this.releaseBuffer(streamId); this.streams.delete(streamId);
    return e;
  }

  clearAll(onEach?: (e: MuxStreamEntry<TMeta>) => void): void {
    for (const e of [...this.streams.values()]) { this.releaseBuffer(e.streamId); onEach?.(e); }
    this.streams.clear(); this.unackedTotalBytes = 0;
  }
}
