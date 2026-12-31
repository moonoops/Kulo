import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, timingSafeEqual } from "node:crypto";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { URL } from "node:url";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
  decodeVoiceBinaryFrame, encodeVoiceBinaryFrame, VOICE_EDGE_TLS_SNI,
  VoiceBinaryFrameType, voiceBinaryPlaybackId,
  type EnvVoiceEdgeClosedMessage, type EnvVoiceEdgeEventMessage, type EnvVoiceEdgeReadyMessage,
  type HubVoiceEdgeCloseMessage, type HubVoiceEdgeCommandMessage, type HubVoiceEdgeOpenMessage,
  type IpFamily, type VoiceCallEvent, type VoiceEdgeControlEvent,
} from "@kulo/protocol";
import { connectPublicIngress, type PublicIngressConnection, type PublicIngressHandler, type PublicIngressListenOptions, type PublicIngressManager } from "./public-ingress.js";
import { isVoiceOpusAvailable, VoiceOpusTranscoder } from "./voice-opus.js";
import { openVoiceEdgeUpstream, type VoiceEdgeUpstreamConnection, type VoiceEdgeUpstreamInput } from "./voice-edge-live.js";

const EDGE_WS_RE = /^\/api\/voice\/edge\/([A-Za-z0-9_-]{1,240})\/socket$/;
const MAX_SESSIONS = 8;
const MAX_BUF = 2 * 1024 * 1024;
const MAX_FRAME = 96 * 1024;

function derLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let x = n; x > 0; x >>= 8) bytes.unshift(x & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, ...parts: Buffer[]) => { const b = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), derLen(b.length), b]); };
const seq = (...p: Buffer[]) => tlv(0x30, ...p);
const set = (...p: Buffer[]) => tlv(0x31, ...p);
const ctx = (n: number, ...p: Buffer[]) => tlv(0xa0 | n, ...p);
const derInt = (b: Buffer | number) => {
  const buf = Buffer.isBuffer(b) ? b : Buffer.from([b]);
  return tlv(0x02, (buf[0]! & 0x80) ? Buffer.concat([Buffer.from([0]), buf]) : buf);
};
const oid = (s: string) => {
  const p = s.split(".").map(Number), out = [p[0]! * 40 + p[1]!];
  for (let i = 2; i < p.length; i++) {
    let v = p[i]!;
    const enc = [v & 0x7f];
    while ((v >>= 7) > 0) enc.unshift((v & 0x7f) | 0x80);
    out.push(...enc);
  }
  return tlv(0x06, Buffer.from(out));
};
const utcTime = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, "0");
  return tlv(0x17, Buffer.from(`${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`, "ascii"));
};

/** Generate an ephemeral in-memory self-signed ECDSA P-256 TLS identity (zero disk writes). */
export function generateEphemeralVoiceEdgeTls(commonName: string = VOICE_EDGE_TLS_SNI): { key: string; cert: string; spkiSHA256: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const spki = publicKey.export({ type: "spki", format: "der" });
  const spkiSHA256 = createHash("sha256").update(spki).digest("hex");
  const alg = seq(oid("1.2.840.10045.4.3.2"));
  const dn = seq(set(seq(oid("2.5.4.3"), tlv(0x0c, Buffer.from(commonName, "utf8")))));
  const now = Date.now();
  const validity = seq(utcTime(new Date(now - 60_000)), utcTime(new Date(now + 30 * 86400_000)));
  const ekuExt = seq(oid("2.5.29.37"), tlv(0x04, seq(oid("1.3.6.1.5.5.7.3.1"))));
  const sanExt = seq(oid("2.5.29.17"), tlv(0x04, seq(tlv(0x82, Buffer.from(commonName, "ascii")))));
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 1;
  const tbs = seq(ctx(0, derInt(2)), derInt(serial), alg, dn, validity, dn, spki, ctx(3, seq(ekuExt, sanExt)));
  const sig = cryptoSign("sha256", tbs, privateKey);
  const der = seq(tbs, alg, tlv(0x03, Buffer.from([0]), sig));
  const cert = `-----BEGIN CERTIFICATE-----\n${der.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
  return { key, cert, spkiSHA256 };
}

function sha256Buf(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function validJpeg(buf: Buffer): boolean {
  return buf.length >= 4 && buf.length <= 256 * 1024 && buf[0] === 0xff && buf[1] === 0xd8 && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
}

function rejectUpgrade(socket: Duplex, status: "401 Unauthorized" | "403 Forbidden" | "404 Not Found" | "409 Conflict") {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
}

const toBuf = (d: RawData) => (Buffer.isBuffer(d) ? d : Array.isArray(d) ? Buffer.concat(d) : Buffer.from(d));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface VoiceEdgeServerOptions {
  publicIngress: PublicIngressManager;
  sniHost?: string;
  openUpstream?: (input: VoiceEdgeUpstreamInput) => Promise<VoiceEdgeUpstreamConnection>;
  onReady: (msg: Omit<EnvVoiceEdgeReadyMessage, "type">) => void;
  onEvent: (msg: Omit<EnvVoiceEdgeEventMessage, "type">) => void;
  onClosed: (msg: Omit<EnvVoiceEdgeClosedMessage, "type">) => void;
}

interface EdgeSession {
  callId: string;
  tokenDigest: Buffer | null;
  spec: HubVoiceEdgeOpenMessage;
  ctl: AbortController;
  connectTimer: NodeJS.Timeout;
  sock?: WebSocket;
  upstream?: VoiceEdgeUpstreamConnection;
  opus?: VoiceOpusTranscoder;
  opusOutSeq: number;
  muted: boolean;
  frameBudget: number;
  frameBudgetAt: number;
  closed: boolean;
}

export class VoiceEdgeServer {
  readonly #opts: VoiceEdgeServerOptions;
  readonly #sniHost: string;
  readonly #sessions = new Map<string, EdgeSession>();
  readonly #clientFamilies = new Map<number, IpFamily>();
  #tls?: { key: string; cert: string; spkiSHA256: string };
  #https?: https.Server;
  #wss?: WebSocketServer;
  #internalPort?: number;
  #ingressHandler?: PublicIngressHandler;
  #enabled = false;
  #closed = false;

  constructor(options: VoiceEdgeServerOptions) {
    this.#opts = options;
    this.#sniHost = (options.sniHost ?? VOICE_EDGE_TLS_SNI).toLowerCase();
  }

  get enabled(): boolean { return this.#enabled && !this.#closed; }
  get spkiSHA256(): string | undefined { return this.#enabled ? this.#tls?.spkiSHA256 : undefined; }
  get listenPort(): number | undefined { return this.#enabled ? this.#opts.publicIngress.listenPort : undefined; }
  get activeSessionCount(): number { return this.#sessions.size; }

  async enable(listenPort: number, listenOpts: PublicIngressListenOptions = {}): Promise<{ spkiSHA256: string; listenPort: number }> {
    if (this.#closed) throw new Error("VoiceEdgeServer is closed");
    if (!this.#tls) this.#tls = generateEphemeralVoiceEdgeTls(this.#sniHost);
    if (!this.#https) {
      const wss = new WebSocketServer({ noServer: true, maxPayload: 352 * 1024 });
      const srv = https.createServer({ key: this.#tls.key, cert: this.#tls.cert }, (_req, res) => {
        res.writeHead(404, { connection: "close" }).end();
      });
      srv.on("upgrade", (req, socket, head) => this.#handleUpgrade(req, socket, head));
      await new Promise<void>((res, rej) => {
        srv.once("error", rej).listen(0, "127.0.0.1", () => { srv.off("error", rej); res(); });
      });
      const addr = srv.address();
      if (!addr || typeof addr === "string") { srv.close(); throw new Error("Voice Edge internal server failed to bind"); }
      this.#https = srv;
      this.#wss = wss;
      this.#internalPort = addr.port;
    }
    const port = this.#internalPort!;
    const handler: PublicIngressHandler = (inc: PublicIngressConnection) => connectPublicIngress(inc, {
      host: "127.0.0.1",
      port,
      onForward: (up, meta) => {
        const localPort = up.localPort;
        if (localPort && meta?.clientIpFamily) {
          this.#clientFamilies.set(localPort, meta.clientIpFamily);
          up.once("close", () => { this.#clientFamilies.delete(localPort); });
        }
      },
    });
    await this.#opts.publicIngress.setSniHandler(this.#sniHost, handler, { ...listenOpts, listenPort });
    this.#ingressHandler = handler;
    this.#enabled = true;
    return { spkiSHA256: this.#tls.spkiSHA256, listenPort: this.#opts.publicIngress.listenPort ?? listenPort };
  }

  async disable(reason = "voice_edge_disabled"): Promise<void> {
    this.#enabled = false;
    this.closeAllSessions(reason, false);
    if (this.#ingressHandler) {
      const h = this.#ingressHandler;
      this.#ingressHandler = undefined;
      await this.#opts.publicIngress.stopAcceptingSni(this.#sniHost, h).catch(() => {});
    }
    const wss = this.#wss;
    const srv = this.#https;
    this.#wss = undefined;
    this.#https = undefined;
    this.#internalPort = undefined;
    this.#clientFamilies.clear();
    if (wss) {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    }
    if (srv) {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.disable("voice_edge_closed");
    this.#tls = undefined;
  }

  openSession(msg: HubVoiceEdgeOpenMessage): void {
    const failReady = (error: string) => {
      this.#opts.onReady({ callId: msg.callId, ok: false, error });
    };
    if (!this.enabled || !this.#tls) return failReady("Voice Edge is disabled on this Env");
    if (this.#sessions.size >= MAX_SESSIONS) return failReady("Voice Edge session limit reached");
    if (this.#sessions.has(msg.callId)) return failReady("Voice Edge call already exists");
    if ((msg.provider as string) === "minicpmo" || !["openai", "gemini", "vertex"].includes(msg.provider)) {
      return failReady("Voice Edge only supports remote cloud providers");
    }
    if (!msg.edgeToken || msg.edgeToken.length < 16 || !msg.apiKey) return failReady("Missing Voice Edge token or credential");
    if (msg.audioCodec === "opus" && !isVoiceOpusAvailable()) return failReady("Opus codec unavailable on Voice Edge");

    const timeoutMs = Math.max(3_000, Math.min(60_000, Number.isFinite(msg.connectTimeoutMs) ? msg.connectTimeoutMs : 30_000));
    const session: EdgeSession = {
      callId: msg.callId,
      tokenDigest: sha256Buf(msg.edgeToken),
      spec: { ...msg },
      ctl: new AbortController(),
      connectTimer: setTimeout(() => this.#closeSession(session, "connect_timeout", true), timeoutMs).unref(),
      opusOutSeq: 0,
      muted: false,
      frameBudget: 6,
      frameBudgetAt: Date.now(),
      closed: false,
    };
    this.#sessions.set(msg.callId, session);
    this.#opts.onReady({
      callId: msg.callId,
      ok: true,
      spkiSHA256: this.#tls.spkiSHA256,
      listenPort: this.listenPort,
    });
  }

  handleCommand(msg: HubVoiceEdgeCommandMessage): void {
    const s = this.#sessions.get(msg.callId);
    if (!s || s.closed) return;
    const cmd = msg.command;
    if (cmd.kind === "client_event") {
      this.#sendClient(s, cmd.event);
      return;
    }
    if (!s.upstream) return;
    switch (cmd.kind) {
      case "task_result":
        s.upstream.sendTaskResult(cmd.delegationId, cmd.text, cmd.final, cmd.silent);
        break;
      case "notification":
        s.upstream.sendNotification(cmd.text, cmd.speak);
        break;
      case "context":
        s.upstream.sendContext(cmd.text);
        break;
      case "watch":
        // Watch instructions are injected via context on non-WebRTC live sessions.
        if (cmd.goal) s.upstream.sendContext(`Observe target: ${cmd.goal}`);
        break;
    }
  }

  closeSession(msg: HubVoiceEdgeCloseMessage): void {
    const s = this.#sessions.get(msg.callId);
    if (s) this.#closeSession(s, msg.reason ?? "hub_closed", false);
  }

  closeAllSessions(reason = "hub_disconnected", notifyHub = false): void {
    for (const s of [...this.#sessions.values()]) {
      this.#closeSession(s, reason, notifyHub);
    }
  }

  #handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.enabled || !this.#wss) return rejectUpgrade(socket, "403 Forbidden");
    const parsed = URL.parse(req.url ?? "/", "https://voice-edge.kulo.internal");
    if (!parsed) return rejectUpgrade(socket, "404 Not Found");
    const match = EDGE_WS_RE.exec(parsed.pathname);
    if (!match) return rejectUpgrade(socket, "404 Not Found");
    const callId = match[1]!;
    const session = this.#sessions.get(callId);
    if (!session || session.closed) return rejectUpgrade(socket, "404 Not Found");
    if (session.sock || !session.tokenDigest) return rejectUpgrade(socket, "409 Conflict");

    const authHeader = req.headers.authorization;
    const bearer = typeof authHeader === "string" ? /^Bearer\s+(\S+)$/i.exec(authHeader)?.[1] : undefined;
    const queryToken = parsed.searchParams.get("token") ?? undefined;
    const supplied = bearer ?? queryToken;
    if (!supplied) return rejectUpgrade(socket, "401 Unauthorized");
    const digest = sha256Buf(supplied);
    if (digest.length !== session.tokenDigest.length || !timingSafeEqual(digest, session.tokenDigest)) {
      return rejectUpgrade(socket, "401 Unauthorized");
    }

    // Consume single-use token immediately so replay is impossible.
    session.tokenDigest.fill(0);
    session.tokenDigest = null;
    session.spec.edgeToken = "";
    clearTimeout(session.connectTimer);

    const clientIpFamily = req.socket.remotePort ? this.#clientFamilies.get(req.socket.remotePort) : undefined;
    this.#wss.handleUpgrade(req, socket, head, (ws) => {
      if (session.closed) { ws.close(1001, "Session closed"); return; }
      session.sock = ws;
      this.#attachClient(session, ws, clientIpFamily);
    });
  }

  #attachClient(s: EdgeSession, ws: WebSocket, ipFamily?: IpFamily): void {
    ws.on("message", (data, isBin) => this.#onClientMessage(s, data, isBin))
      .once("close", () => this.#closeSession(s, "client_closed", true))
      .once("error", () => this.#closeSession(s, "client_error", true));
    this.#sendClient(s, { type: "state", state: "connecting" });
    this.#opts.onEvent({ callId: s.callId, event: { kind: "client_connected", ...(ipFamily ? { ipFamily } : {}) } });

    const openFn = this.#opts.openUpstream ?? openVoiceEdgeUpstream;
    void openFn({
      provider: s.spec.provider,
      modelId: s.spec.modelId,
      voice: s.spec.voice,
      apiKey: s.spec.apiKey,
      baseUrl: s.spec.baseUrl,
      vertexProject: s.spec.vertexProject,
      vertexLocation: s.spec.vertexLocation,
      instructions: s.spec.instructions,
      history: s.spec.history,
      inputSampleRate: s.spec.inputSampleRate,
      outputSampleRate: s.spec.outputSampleRate,
      liveMode: s.spec.liveMode,
      speechEagerness: s.spec.speechEagerness,
      signal: s.ctl.signal,
      onAudio: (pcmBase64, sampleRate) => this.#sendClientAudio(s, pcmBase64, sampleRate),
      onInterrupted: () => {
        s.opus?.resetOutput();
        this.#sendClient(s, { type: "interrupted" });
      },
      onEvent: (ev) => this.#onUpstreamEvent(s, ev),
    }).then((conn) => {
      // Wipe plaintext credential from session spec as soon as upstream handshake finishes.
      s.spec.apiKey = "";
      s.spec.instructions = "";
      s.spec.history = [];
      if (s.closed) { conn.close(); return; }
      s.upstream = conn;
      if (s.muted) conn.setMuted(true);
      void conn.closed.then(() => this.#closeSession(s, "upstream_closed", true));
    }).catch(() => {
      s.spec.apiKey = "";
      if (!s.closed) {
        this.#sendClient(s, { type: "error", code: "voice_edge_upstream_failed", message: "边缘节点无法连接实时语音上游服务。" });
        this.#closeSession(s, "upstream_open_failed", true);
      }
    });
  }

  #opus(s: EdgeSession): VoiceOpusTranscoder {
    return (s.opus ??= new VoiceOpusTranscoder({
      inputSampleRate: s.spec.inputSampleRate,
      outputSampleRate: s.spec.outputSampleRate,
    }));
  }

  #sendClientAudio(s: EdgeSession, pcmBase64: string, sampleRate: number): void {
    if (s.closed || !s.sock || s.sock.readyState !== 1) return;
    if (s.sock.bufferedAmount > MAX_BUF) { this.#closeSession(s, "client_backpressure", true); return; }
    if (s.spec.audioCodec === "opus") {
      try {
        const pcm = Buffer.from(pcmBase64, "base64");
        for (const pkt of this.#opus(s).encodePcm16Chunk(pcm)) {
          if (s.closed || s.sock.readyState !== 1 || s.sock.bufferedAmount > MAX_BUF) {
            this.#closeSession(s, "client_backpressure", true);
            return;
          }
          const seqNum = ++s.opusOutSeq;
          const wire = encodeVoiceBinaryFrame({ type: VoiceBinaryFrameType.AudioOut, playbackSeq: seqNum, durationMs: pkt.durationMs, payload: pkt.opus });
          s.sock.send(wire, { binary: true });
        }
      } catch {
        this.#closeSession(s, "opus_encode_failed", true);
      }
      return;
    }
    const seqNum = ++s.opusOutSeq;
    this.#sendClient(s, { type: "audio", data: pcmBase64, sampleRate, playbackId: voiceBinaryPlaybackId(seqNum) });
  }

  #onUpstreamEvent(s: EdgeSession, ev: VoiceEdgeControlEvent): void {
    if (s.closed) return;
    this.#opts.onEvent({ callId: s.callId, event: ev });
    switch (ev.kind) {
      case "state": this.#sendClient(s, { type: "state", state: ev.state }); break;
      case "transcript": this.#sendClient(s, { type: "transcript", role: ev.role, text: ev.text, final: ev.final, ...(ev.id ? { id: ev.id } : {}), ...(ev.incomplete ? { incomplete: true } : {}) }); break;
      case "usage": this.#sendClient(s, { type: "usage", seconds: ev.seconds, estimatedUsd: ev.estimatedUsd }); break;
      case "standby": this.#sendClient(s, { type: "standby", active: ev.active }); break;
      case "notice": this.#sendClient(s, { type: "notice", message: ev.message }); break;
      case "error": this.#sendClient(s, { type: "error", message: ev.message, ...(ev.code ? { code: ev.code } : {}) }); break;
    }
  }

  #onClientMessage(s: EdgeSession, raw: RawData, binary: boolean): void {
    if (s.closed) return;
    const buf = toBuf(raw);
    if (binary) {
      if (s.spec.audioCodec !== "opus") return this.#closeSession(s, "invalid_binary_audio", true);
      let frame: ReturnType<typeof decodeVoiceBinaryFrame>;
      try { frame = decodeVoiceBinaryFrame(buf); } catch { return this.#closeSession(s, "invalid_binary_audio", true); }
      if (frame.type !== VoiceBinaryFrameType.AudioIn) return this.#closeSession(s, "invalid_binary_audio", true);
      if (s.muted) return;
      try {
        const pcm = this.#opus(s).decodeToPcm16(frame.payload);
        s.upstream?.sendAudio(pcm.toString("base64"));
      } catch {
        this.#closeSession(s, "opus_decode_failed", true);
      }
      return;
    }
    if (buf.length > 352 * 1024) return this.#closeSession(s, "frame_too_large", true);
    let msg: unknown;
    try { msg = JSON.parse(buf.toString("utf8")); } catch { return this.#closeSession(s, "invalid_json", true); }
    if (!isRecord(msg)) return this.#closeSession(s, "invalid_json", true);
    if (msg.type === "close") return this.#closeSession(s, "client_close_request", true);
    if (msg.type === "mute" && typeof msg.muted === "boolean") {
      s.muted = msg.muted;
      s.upstream?.setMuted(s.muted);
      return;
    }
    if (msg.type === "audio.played") return;
    if (msg.type === "audio" && typeof msg.data === "string" && buf.length <= MAX_FRAME) {
      if (!s.muted) s.upstream?.sendAudio(msg.data);
      return;
    }
    if (msg.type === "video.frame" && s.spec.videoTransport === "frames" && typeof msg.jpeg === "string" && msg.jpeg.length <= 349528) {
      const jpeg = Buffer.from(msg.jpeg, "base64");
      if (jpeg.toString("base64") !== msg.jpeg || !validJpeg(jpeg)) return;
      const now = Date.now();
      s.frameBudget = Math.min(6, s.frameBudget + ((Math.max(0, now - s.frameBudgetAt) / 1000) * 2));
      s.frameBudgetAt = now;
      if (s.frameBudget < 1) return;
      s.frameBudget -= 1;
      s.upstream?.sendVideoFrame(msg.jpeg);
      return;
    }
    if (["video", "ui", "watch", "remember", "frame.reply"].includes(String(msg.type))) {
      this.#opts.onEvent({ callId: s.callId, event: { kind: "client_input", payload: msg } });
    }
  }

  #sendClient(s: EdgeSession, ev: VoiceCallEvent): void {
    if (s.closed || !s.sock || s.sock.readyState !== 1) return;
    if (s.sock.bufferedAmount > MAX_BUF) { this.#closeSession(s, "client_backpressure", true); return; }
    try { s.sock.send(JSON.stringify(ev)); } catch { this.#closeSession(s, "client_send_failed", true); }
  }

  #closeSession(s: EdgeSession, reason: string, notifyHub: boolean): void {
    if (s.closed) return;
    s.closed = true;
    clearTimeout(s.connectTimer);
    this.#sessions.delete(s.callId);
    // Zero and wipe all sensitive in-memory state immediately (zero disk persistence).
    s.tokenDigest?.fill(0);
    s.tokenDigest = null;
    s.spec.apiKey = "";
    s.spec.edgeToken = "";
    s.spec.instructions = "";
    s.spec.history = [];
    s.ctl.abort();
    s.opus?.close();
    s.opus = undefined;
    s.upstream?.close();
    s.upstream = undefined;
    const sock = s.sock;
    s.sock = undefined;
    if (sock && (sock.readyState === 0 || sock.readyState === 1)) {
      try { sock.close(1000, reason.slice(0, 80)); } catch { sock.terminate(); }
    }
    if (notifyHub) this.#opts.onClosed({ callId: s.callId, reason });
  }
}
