// SPDX-License-Identifier: Apache-2.0
import {
  constantTimeEqual, hexDecode, sha256, utf8Encode,
  type CfDurableObjectStorage, type CfDurableObjectTransaction,
} from "@kulo/edge-core";
import {
  deriveSignalGrantRevocationKey, WS_CLOSE_BINARY_NOT_ALLOWED, WS_CLOSE_GRANT_REVOKED,
  WS_CLOSE_INVALID_FRAME, WS_CLOSE_MESSAGE_TOO_BIG, WS_CLOSE_PAIRING_EXPIRED,
  WS_CLOSE_RATE_LIMITED, WS_CLOSE_ROOM_FULL, WS_CLOSE_SESSION_REPLACED,
  WS_CLOSE_STALE_CLUSTER_EPOCH, WS_CLOSE_TOKEN_EXPIRED, type SignalIceConfig, type SignalIceServer,
} from "./schema.js";

// --- Strict Whitelisted Anti-Relay Signaling Frames ---

export const SIGNAL_MAX_FRAME_BYTES = 4096;
export const SIGNAL_MAX_MESSAGES_PER_MIN = 30;
export const SIGNAL_RATE_WINDOW_MS = 60_000;
export const SIGNAL_MAX_CANDIDATES_PER_ATTEMPT = 16;
export const SIGNAL_ACTIVE_WINDOW_MS = 30_000;
export const MAX_ROOM_CLIENTS = 8;
export const PAIRING_CLIENT_DEVICE_ID = "pairing-client";

export interface DialRequestFrame {
  type: "dial_request"; attemptId: string; ufrag: string; pwd: string; candidates?: string[]; fromDeviceId?: string;
}
export interface DialAnswerFrame {
  type: "dial_answer"; attemptId: string; toDeviceId?: string; ufrag: string; pwd: string; candidates?: string[];
}
export interface TrickleCandidateFrame {
  type: "trickle_candidate"; attemptId: string; toDeviceId?: string; fromDeviceId?: string; candidate: string;
}
export interface DialCancelFrame {
  type: "dial_cancel"; attemptId: string; toDeviceId?: string; fromDeviceId?: string; reason?: string;
}
export interface PeerStatusFrame {
  type: "peer_status"; role?: "hub" | "client"; deviceId?: string; online?: boolean; roomEpoch?: number;
}
export interface IceConfigFrame {
  type: "ice_config"; roomEpoch?: number; peerOnline?: boolean; expiresAt?: number; iceServers?: SignalIceServer[];
}
export type SignalControlFrame =
  | DialRequestFrame | DialAnswerFrame | TrickleCandidateFrame | DialCancelFrame | PeerStatusFrame | IceConfigFrame;
export type FrameParseResult =
  | { ok: true; kind: "ping" }
  | { ok: true; kind: "frame"; frame: SignalControlFrame }
  | { ok: false; reason: "binary_not_allowed" | "message_too_big" | "invalid_frame" };

const ATTEMPT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DEVICE_RE = /^[A-Za-z0-9._-]{1,128}$/;
const CTRL_RE = /[\x00-\x1f\x7f]/;
const INVALID: FrameParseResult = { ok: false, reason: "invalid_frame" };
const isClean = (v: unknown, min: number, max: number): v is string =>
  typeof v === "string" && v.length >= min && v.length <= max && !CTRL_RE.test(v);
const FRAME_KEYS: Record<string, readonly string[]> = {
  dial_request: ["type", "attemptId", "ufrag", "pwd", "candidates"],
  dial_answer: ["type", "attemptId", "toDeviceId", "ufrag", "pwd", "candidates"],
  trickle_candidate: ["type", "attemptId", "toDeviceId", "candidate"],
  dial_cancel: ["type", "attemptId", "toDeviceId", "reason"],
  peer_status: ["type"],
  ice_config: ["type"],
};

/** Anti-relay physical hard lock: reject binary (1003), plain "ping", >4096B UTF-8 (1009), strict whitelist. */
export function parseIncomingSignalMessage(raw: string | ArrayBuffer | ArrayBufferView): FrameParseResult {
  if (typeof raw !== "string") return { ok: false, reason: "binary_not_allowed" };
  if (raw === "ping") return { ok: true, kind: "ping" };
  if (utf8Encode(raw).byteLength > SIGNAL_MAX_FRAME_BYTES) return { ok: false, reason: "message_too_big" };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return INVALID; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return INVALID;
  const o = parsed as Record<string, unknown>;
  const type = typeof o.type === "string" ? o.type : "";
  const allowed = FRAME_KEYS[type];
  if (!allowed || !Reflect.ownKeys(o).every(k => typeof k === "string" && allowed.includes(k))) return INVALID;
  if (type === "peer_status" || type === "ice_config") return { ok: true, kind: "frame", frame: { type } };
  if (typeof o.attemptId !== "string" || !ATTEMPT_RE.test(o.attemptId)) return INVALID;
  const toDeviceId = type !== "dial_request" ? o.toDeviceId : undefined;
  if (toDeviceId !== undefined && (typeof toDeviceId !== "string" || !DEVICE_RE.test(toDeviceId))) return INVALID;
  const toOpt = toDeviceId !== undefined ? { toDeviceId } : {};

  if (type === "dial_request" || type === "dial_answer") {
    if (!isClean(o.ufrag, 1, 128) || !isClean(o.pwd, 1, 256)) return INVALID;
    if (o.candidates !== undefined
      && (!Array.isArray(o.candidates) || o.candidates.length > SIGNAL_MAX_CANDIDATES_PER_ATTEMPT
        || !o.candidates.every(c => isClean(c, 1, 512)))) return INVALID;
    const candOpt = o.candidates !== undefined ? { candidates: o.candidates as string[] } : {};
    return {
      ok: true, kind: "frame",
      frame: type === "dial_request"
        ? { type, attemptId: o.attemptId, ufrag: o.ufrag, pwd: o.pwd, ...candOpt }
        : { type, attemptId: o.attemptId, ufrag: o.ufrag, pwd: o.pwd, ...toOpt, ...candOpt },
    };
  }
  if (type === "trickle_candidate") {
    if (!isClean(o.candidate, 1, 512)) return INVALID;
    return { ok: true, kind: "frame", frame: { type, attemptId: o.attemptId, candidate: o.candidate, ...toOpt } };
  }
  if (o.reason !== undefined && !isClean(o.reason, 1, 64)) return INVALID;
  return {
    ok: true, kind: "frame",
    frame: { type: "dial_cancel", attemptId: o.attemptId, ...toOpt, ...(o.reason !== undefined ? { reason: o.reason } : {}) },
  };
}

// --- Hibernation-Safe Signal Room & 10-Minute Pairing Engine ---

const MAX_TRACKED_ATTEMPTS = 6;
const ROOM_META_KEY = "room_meta";
const PAIRING_SESSION_KEY = "pairing_session";

export interface SignalSocketAttachment {
  v: 1; kind: "room" | "pairing"; role: "hub" | "client"; roomId: string; deviceId?: string;
  deviceHash: string; grantGeneration: number; roomEpoch: number; clusterEpoch: number;
  exp: number; winStart: number; msgCount: number; attempts: Record<string, number>;
  dialExp?: number; dialAttemptId?: string;
}
export interface PersistedRoomMeta { maxClusterEpoch: number; minRoomEpoch: number; revokedGrants: Record<string, number> }
export interface PersistedPairingSession {
  sessionId: string; hubId: string; spkiSHA256: string; joinSecretHash: string;
  ipHash: string; createdAt: number; expiresAt: number; clientJoined: boolean; clientDeviceHash?: string;
}
export interface SignalWebSocket {
  accept?(): void; send(data: string): void; close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void; deserializeAttachment(): unknown;
}
export type SignalRoomStorageTx = CfDurableObjectTransaction;
export type SignalRoomStorage = CfDurableObjectStorage;
export interface SignalRoomHost {
  readonly storage: SignalRoomStorage;
  acceptWebSocket(ws: SignalWebSocket, tags: string[]): void;
  getWebSockets(tag?: string): SignalWebSocket[];
  blockConcurrencyWhile<T>(operation: () => Promise<T>): Promise<T>;
  now(): number;
  getIceConfig(now: number): SignalIceConfig;
  onPairingClosed?(ipHash: string, sessionId: string, now: number): Promise<void> | void;
}
export interface ConnectPeerParams {
  kind: "room" | "pairing"; role: "hub" | "client"; roomId: string; hubId: string; spkiSHA256: string;
  deviceId?: string; deviceHash: string; grantGeneration: number; roomEpoch: number; clusterEpoch: number; exp: number;
}
export interface RoomRevokeCommand {
  target?: { deviceHash: string; grantGeneration: number; expiresAt: number };
  bumpRoomEpoch?: boolean; minRoomEpoch?: number; hubRoomEpoch?: number;
}
export interface RoomRevokeResult { minRoomEpoch: number; kickedCount: number }
export type PairingJoinOutcome =
  | { ok: true; hubId: string; spkiSHA256: string; expiresAt: number }
  | { ok: false; code: "pairing_session_not_found" | "pairing_session_expired" | "pairing_slot_taken" | "invalid_invite_proof" };

const defaultMeta = (): PersistedRoomMeta => ({ maxClusterEpoch: 0, minRoomEpoch: 1, revokedGrants: {} });
const safeSend = (ws: SignalWebSocket, payload: object) => { try { ws.send(JSON.stringify(payload)); } catch { /* closing */ } };
const safeClose = (ws: SignalWebSocket, code: number, reason: string) => { try { ws.close(code, reason); } catch { /* closed */ } };

function rejectPending(ws: SignalWebSocket, code: number, reason: string) {
  try { ws.accept?.(); } catch { /* accepted */ }
  safeClose(ws, code, reason);
  return { accepted: false as const, closeCode: code, closeReason: reason };
}

function readAttachment(ws: SignalWebSocket): SignalSocketAttachment | undefined {
  const raw = ws.deserializeAttachment();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const a = raw as Record<string, unknown>;
  const ok = a.v === 1 && (a.kind === "room" || a.kind === "pairing") && (a.role === "hub" || a.role === "client")
    && typeof a.roomId === "string" && typeof a.deviceHash === "string"
    && typeof a.grantGeneration === "number" && typeof a.roomEpoch === "number"
    && typeof a.clusterEpoch === "number" && typeof a.exp === "number"
    && typeof a.winStart === "number" && typeof a.msgCount === "number"
    && a.attempts !== null && typeof a.attempts === "object" && !Array.isArray(a.attempts);
  return ok ? (raw as SignalSocketAttachment) : undefined;
}

function isRevoked(meta: PersistedRoomMeta, state: SignalSocketAttachment, now: number): boolean {
  if (state.roomEpoch < meta.minRoomEpoch) return true;
  if (state.role !== "client") return false;
  const exp = meta.revokedGrants[deriveSignalGrantRevocationKey(state.deviceHash, state.grantGeneration)];
  return exp !== undefined && exp > now;
}

/** Hot-path `handleMessage` performs ZERO SQLite writes (persists counters solely in `ws.serializeAttachment()`). */
export class SignalRoomEngine {
  #metaCache?: PersistedRoomMeta;
  #alarmAt?: number;

  constructor(private readonly host: SignalRoomHost) {}

  async #readMeta(): Promise<PersistedRoomMeta> {
    return (this.#metaCache ??= (await this.host.storage.get<PersistedRoomMeta>(ROOM_META_KEY)) ?? defaultMeta());
  }

  async #scheduleEarlier(deadline: number): Promise<void> {
    if (!Number.isSafeInteger(deadline) || deadline <= 0) return;
    if (this.#alarmAt !== undefined && this.#alarmAt <= deadline) return;
    this.#alarmAt = deadline;
    await this.host.storage.setAlarm(deadline);
  }

  async initPairingSession(session: Omit<PersistedPairingSession, "clientJoined">): Promise<void> {
    await this.host.storage.transaction(async tx => {
      const existing = await tx.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
      if (existing && existing.expiresAt > session.createdAt) throw new Error("pairing_session_collision");
      await tx.put(PAIRING_SESSION_KEY, { ...session, clientJoined: false });
      await tx.setAlarm(session.expiresAt);
    });
    this.#alarmAt = session.expiresAt;
  }

  async joinPairingSession(inviteProof: string, deviceHash: string, now = this.host.now()): Promise<PairingJoinOutcome> {
    const computedHash = await sha256(utf8Encode(inviteProof));
    return this.host.storage.transaction(async tx => {
      const s = await tx.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
      if (!s) return { ok: false, code: "pairing_session_not_found" };
      if (s.expiresAt <= now) return { ok: false, code: "pairing_session_expired" };
      if (s.clientJoined) return { ok: false, code: "pairing_slot_taken" };
      if (!constantTimeEqual(computedHash, hexDecode(s.joinSecretHash))) return { ok: false, code: "invalid_invite_proof" };
      await tx.put(PAIRING_SESSION_KEY, { ...s, clientJoined: true, clientDeviceHash: deviceHash });
      return { ok: true, hubId: s.hubId, spkiSHA256: s.spkiSHA256, expiresAt: s.expiresAt };
    });
  }

  async cancelPairingSession(expectedHubId: string, now = this.host.now()): Promise<boolean> {
    const session = await this.host.storage.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
    if (!session || session.hubId !== expectedHubId) return false;
    await this.#teardownPairing(session, now);
    return true;
  }

  async #teardownPairing(session: PersistedPairingSession, now: number): Promise<void> {
    for (const ws of this.host.getWebSockets()) safeClose(ws, WS_CLOSE_PAIRING_EXPIRED, "pairing_expired");
    this.#alarmAt = undefined;
    await this.host.storage.deleteAlarm();
    await this.host.storage.deleteAll();
    await this.host.onPairingClosed?.(session.ipHash, session.sessionId, now);
  }

  async revoke(command: RoomRevokeCommand, now = this.host.now()): Promise<RoomRevokeResult> {
    let nextMeta!: PersistedRoomMeta;
    let nextAlarm: number | undefined;
    await this.host.storage.transaction(async tx => {
      const meta = (await tx.get<PersistedRoomMeta>(ROOM_META_KEY)) ?? defaultMeta();
      const pruned: Record<string, number> = {};
      for (const [key, exp] of Object.entries(meta.revokedGrants)) {
        if (exp > now) { pruned[key] = exp; nextAlarm = nextAlarm === undefined ? exp : Math.min(nextAlarm, exp); }
      }
      if (command.target && command.target.expiresAt > now) {
        const key = deriveSignalGrantRevocationKey(command.target.deviceHash, command.target.grantGeneration);
        const exp = Math.max(pruned[key] ?? 0, command.target.expiresAt);
        pruned[key] = exp;
        nextAlarm = nextAlarm === undefined ? exp : Math.min(nextAlarm, exp);
      }
      let minRoomEpoch = meta.minRoomEpoch;
      if (command.bumpRoomEpoch) minRoomEpoch = Math.max(minRoomEpoch, command.hubRoomEpoch ?? minRoomEpoch) + 1;
      if (command.minRoomEpoch !== undefined) minRoomEpoch = Math.max(minRoomEpoch, command.minRoomEpoch);
      nextMeta = { maxClusterEpoch: meta.maxClusterEpoch, minRoomEpoch, revokedGrants: pruned };
      await tx.put(ROOM_META_KEY, nextMeta);
      if (nextAlarm !== undefined) await tx.setAlarm(nextAlarm);
    });
    this.#metaCache = nextMeta;
    if (nextAlarm !== undefined) this.#alarmAt = this.#alarmAt === undefined ? nextAlarm : Math.min(this.#alarmAt, nextAlarm);
    let kickedCount = 0;
    for (const ws of this.host.getWebSockets()) {
      const state = readAttachment(ws);
      if (state?.kind === "room" && isRevoked(nextMeta, state, now)) {
        safeClose(ws, WS_CLOSE_GRANT_REVOKED, "grant_revoked");
        kickedCount++;
      }
    }
    return { minRoomEpoch: nextMeta.minRoomEpoch, kickedCount };
  }

  async connectWebSocket(ws: SignalWebSocket, params: ConnectPeerParams): Promise<{ accepted: boolean; closeCode?: number; closeReason?: string }> {
    const now = this.host.now();
    if (params.exp <= now) return rejectPending(ws, WS_CLOSE_TOKEN_EXPIRED, "token_expired");
    return params.kind === "pairing" ? this.#connectPairing(ws, params, now) : this.#connectRoom(ws, params, now);
  }

  async #acceptAndInit(ws: SignalWebSocket, tags: string[], state: SignalSocketAttachment, minRoomEpoch: number, now: number) {
    this.host.acceptWebSocket(ws, tags);
    ws.serializeAttachment(state);
    await this.#scheduleEarlier(state.exp);
    const effective = Math.max(state.roomEpoch, minRoomEpoch);
    const peers = this.host.getWebSockets(state.role === "hub" ? "role:client" : "role:hub");
    this.#sendIce(ws, effective, peers.length > 0, now);
    const status = state.role === "hub"
      ? { type: "peer_status", role: "hub", online: true, roomEpoch: effective }
      : { type: "peer_status", role: "client", deviceId: state.deviceId, online: true };
    for (const peer of peers) safeSend(peer, status);
    return { accepted: true as const };
  }

  #sendIce(ws: SignalWebSocket, roomEpoch: number, peerOnline: boolean, now: number): void {
    const ice = this.host.getIceConfig(now);
    safeSend(ws, { type: "ice_config", roomEpoch, peerOnline, ...(ice.expiresAt !== undefined ? { expiresAt: ice.expiresAt } : {}), iceServers: ice.iceServers });
  }

  async #connectPairing(ws: SignalWebSocket, params: ConnectPeerParams, now: number) {
    const session = await this.host.storage.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
    if (!session || session.expiresAt <= now) return rejectPending(ws, WS_CLOSE_PAIRING_EXPIRED, "pairing_expired");
    if (session.hubId !== params.hubId || session.spkiSHA256 !== params.spkiSHA256) return rejectPending(ws, WS_CLOSE_GRANT_REVOKED, "grant_revoked");
    if (params.role === "client" && (!session.clientJoined || session.clientDeviceHash !== params.deviceHash)) {
      return rejectPending(ws, WS_CLOSE_GRANT_REVOKED, "grant_revoked");
    }
    const roleTag = `role:${params.role}`;
    for (const prev of this.host.getWebSockets(roleTag)) safeClose(prev, WS_CLOSE_SESSION_REPLACED, "session_replaced");
    const isClient = params.role === "client";
    const attachment: SignalSocketAttachment = {
      v: 1, kind: "pairing", role: params.role, roomId: params.roomId,
      ...(isClient ? { deviceId: PAIRING_CLIENT_DEVICE_ID } : {}),
      deviceHash: params.deviceHash, grantGeneration: 1, roomEpoch: 1, clusterEpoch: 0,
      exp: Math.min(params.exp, session.expiresAt), winStart: now, msgCount: 0, attempts: {},
    };
    return this.#acceptAndInit(ws, isClient ? [roleTag, `device:${PAIRING_CLIENT_DEVICE_ID}`] : [roleTag], attachment, 1, now);
  }

  async #connectRoom(ws: SignalWebSocket, params: ConnectPeerParams, now: number) {
    let meta = await this.#readMeta();
    const state: SignalSocketAttachment = {
      v: 1, kind: "room", role: params.role, roomId: params.roomId,
      ...(params.role === "client" && params.deviceId ? { deviceId: params.deviceId } : {}),
      deviceHash: params.deviceHash, grantGeneration: params.grantGeneration, roomEpoch: params.roomEpoch,
      clusterEpoch: params.clusterEpoch, exp: params.exp, winStart: now, msgCount: 0, attempts: {},
    };
    if (isRevoked(meta, state, now)) return rejectPending(ws, WS_CLOSE_GRANT_REVOKED, "grant_revoked");
    if (params.role === "hub") {
      if (params.clusterEpoch < meta.maxClusterEpoch) return rejectPending(ws, WS_CLOSE_STALE_CLUSTER_EPOCH, "stale_cluster_epoch");
      if (params.clusterEpoch > meta.maxClusterEpoch) {
        let stale = false;
        await this.host.storage.transaction(async tx => {
          const cur = (await tx.get<PersistedRoomMeta>(ROOM_META_KEY)) ?? defaultMeta();
          if (params.clusterEpoch < cur.maxClusterEpoch) { stale = true; meta = cur; return; }
          meta = { ...cur, maxClusterEpoch: params.clusterEpoch };
          await tx.put(ROOM_META_KEY, meta);
        });
        this.#metaCache = meta;
        if (stale) return rejectPending(ws, WS_CLOSE_STALE_CLUSTER_EPOCH, "stale_cluster_epoch");
      }
      for (const prev of this.host.getWebSockets("role:hub")) safeClose(prev, WS_CLOSE_SESSION_REPLACED, "session_replaced");
      return this.#acceptAndInit(ws, ["role:hub"], state, meta.minRoomEpoch, now);
    }
    const deviceTag = `device:${params.deviceId!}`;
    const existing = this.host.getWebSockets(deviceTag);
    if (this.host.getWebSockets("role:client").filter(s => !existing.includes(s)).length >= MAX_ROOM_CLIENTS) {
      return rejectPending(ws, WS_CLOSE_ROOM_FULL, "room_full");
    }
    for (const prev of existing) safeClose(prev, WS_CLOSE_SESSION_REPLACED, "session_replaced");
    return this.#acceptAndInit(ws, ["role:client", deviceTag], state, meta.minRoomEpoch, now);
  }

  async handleMessage(ws: SignalWebSocket, raw: string | ArrayBuffer | ArrayBufferView): Promise<void> {
    const parsed = parseIncomingSignalMessage(raw);
    if (!parsed.ok) {
      safeClose(ws, parsed.reason === "binary_not_allowed" ? WS_CLOSE_BINARY_NOT_ALLOWED
        : parsed.reason === "message_too_big" ? WS_CLOSE_MESSAGE_TOO_BIG : WS_CLOSE_INVALID_FRAME, parsed.reason);
      return;
    }
    if (parsed.kind === "ping") { try { ws.send("pong"); } catch { /* closing */ } return; }
    const now = this.host.now();
    const state = readAttachment(ws);
    if (!state) { safeClose(ws, WS_CLOSE_INVALID_FRAME, "invalid_frame"); return; }
    if (now >= state.exp) {
      const p = state.kind === "pairing";
      safeClose(ws, p ? WS_CLOSE_PAIRING_EXPIRED : WS_CLOSE_TOKEN_EXPIRED, p ? "pairing_expired" : "token_expired");
      return;
    }
    let minRoomEpoch = 1;
    if (state.kind === "room") {
      const meta = await this.#readMeta();
      minRoomEpoch = meta.minRoomEpoch;
      if (isRevoked(meta, state, now)) { safeClose(ws, WS_CLOSE_GRANT_REVOKED, "grant_revoked"); return; }
    }
    if (now - state.winStart >= SIGNAL_RATE_WINDOW_MS) { state.winStart = now; state.msgCount = 0; }
    if (++state.msgCount > SIGNAL_MAX_MESSAGES_PER_MIN) {
      ws.serializeAttachment(state); safeClose(ws, WS_CLOSE_RATE_LIMITED, "rate_limited"); return;
    }
    const frame = parsed.frame;
    const effective = Math.max(state.roomEpoch, minRoomEpoch);
    if (frame.type === "ice_config") {
      ws.serializeAttachment(state);
      this.#sendIce(ws, effective, this.host.getWebSockets(state.role === "hub" ? "role:client" : "role:hub").length > 0, now);
      return;
    }
    if (frame.type === "peer_status") {
      ws.serializeAttachment(state);
      safeSend(ws, state.role === "client"
        ? { type: "peer_status", role: "hub", online: this.host.getWebSockets("role:hub").length > 0, roomEpoch: effective }
        : { type: "peer_status", role: "client", online: this.host.getWebSockets("role:client").length > 0 });
      return;
    }
    if (frame.type === "trickle_candidate") {
      const count = state.attempts[frame.attemptId] ?? 0;
      if (count >= SIGNAL_MAX_CANDIDATES_PER_ATTEMPT) { ws.serializeAttachment(state); return; }
      const keys = Object.keys(state.attempts);
      if (!Object.hasOwn(state.attempts, frame.attemptId) && keys.length >= MAX_TRACKED_ATTEMPTS) delete state.attempts[keys[0]!];
      state.attempts[frame.attemptId] = count + 1;
      ws.serializeAttachment(state);
      this.#forwardPeer(state, frame);
      return;
    }
    if (frame.type === "dial_request") {
      if (state.role !== "client") { ws.serializeAttachment(state); safeClose(ws, WS_CLOSE_INVALID_FRAME, "invalid_frame"); return; }
      state.dialExp = Math.min(state.exp, now + SIGNAL_ACTIVE_WINDOW_MS);
      state.dialAttemptId = frame.attemptId;
      ws.serializeAttachment(state);
      await this.#scheduleEarlier(state.dialExp);
      const hubs = this.host.getWebSockets("role:hub");
      if (!hubs.length) { safeSend(ws, { type: "peer_status", role: "hub", online: false, roomEpoch: effective }); return; }
      for (const hub of hubs) safeSend(hub, { ...frame, fromDeviceId: state.deviceId });
      return;
    }
    if (frame.type === "dial_answer") {
      if (state.role !== "hub") { ws.serializeAttachment(state); safeClose(ws, WS_CLOSE_INVALID_FRAME, "invalid_frame"); return; }
      ws.serializeAttachment(state);
      for (const target of this.#clientTargets(state.kind, frame.toDeviceId)) {
        const ts = readAttachment(target);
        if (ts?.dialAttemptId === frame.attemptId) { ts.dialExp = undefined; ts.dialAttemptId = undefined; target.serializeAttachment(ts); }
        safeSend(target, frame);
      }
      return;
    }
    if (state.role === "client" && state.dialAttemptId === frame.attemptId) { state.dialExp = undefined; state.dialAttemptId = undefined; }
    ws.serializeAttachment(state);
    this.#forwardPeer(state, frame);
  }

  #clientTargets(kind: "room" | "pairing", toDeviceId?: string): SignalWebSocket[] {
    return toDeviceId ? this.host.getWebSockets(`device:${toDeviceId}`)
      : kind === "pairing" ? this.host.getWebSockets("role:client") : [];
  }

  #forwardPeer(sender: SignalSocketAttachment, frame: { toDeviceId?: string }): void {
    if (sender.role === "client") {
      for (const hub of this.host.getWebSockets("role:hub")) safeSend(hub, { ...frame, fromDeviceId: sender.deviceId });
    } else {
      for (const target of this.#clientTargets(sender.kind, frame.toDeviceId)) safeSend(target, frame);
    }
  }

  handleClose(ws: SignalWebSocket): void {
    const state = readAttachment(ws);
    if (!state) return;
    if (state.role === "hub") {
      if (!this.host.getWebSockets("role:hub").some(s => s !== ws)) {
        for (const c of this.host.getWebSockets("role:client")) safeSend(c, { type: "peer_status", role: "hub", online: false });
      }
    } else if (state.deviceId && !this.host.getWebSockets(`device:${state.deviceId}`).some(s => s !== ws)) {
      for (const h of this.host.getWebSockets("role:hub")) safeSend(h, { type: "peer_status", role: "client", deviceId: state.deviceId, online: false });
    }
  }

  async handleAlarm(): Promise<void> {
    await this.host.blockConcurrencyWhile(async () => {
      const now = this.host.now();
      this.#alarmAt = undefined;
      const pairing = await this.host.storage.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
      if (pairing && now >= pairing.expiresAt) { await this.#teardownPairing(pairing, now); return; }
      let nextAlarm = pairing ? pairing.expiresAt : Infinity;
      for (const ws of this.host.getWebSockets()) {
        const state = readAttachment(ws);
        if (!state) continue;
        if (now >= state.exp) { safeClose(ws, WS_CLOSE_TOKEN_EXPIRED, "token_expired"); continue; }
        nextAlarm = Math.min(nextAlarm, state.exp);
        if (state.dialExp !== undefined) {
          if (now >= state.dialExp) {
            const attemptId = state.dialAttemptId;
            state.dialExp = undefined; state.dialAttemptId = undefined;
            ws.serializeAttachment(state);
            if (attemptId) safeSend(ws, { type: "dial_cancel", attemptId, reason: "signal_window_timeout" });
          } else nextAlarm = Math.min(nextAlarm, state.dialExp);
        }
      }
      const meta = await this.host.storage.get<PersistedRoomMeta>(ROOM_META_KEY);
      if (meta) {
        let dirty = false;
        const kept: Record<string, number> = {};
        for (const [key, exp] of Object.entries(meta.revokedGrants)) {
          if (exp > now) { kept[key] = exp; nextAlarm = Math.min(nextAlarm, exp); } else dirty = true;
        }
        if (dirty) { this.#metaCache = { ...meta, revokedGrants: kept }; await this.host.storage.put(ROOM_META_KEY, this.#metaCache); }
      }
      if (Number.isFinite(nextAlarm)) await this.#scheduleEarlier(nextAlarm);
      else await this.host.storage.deleteAlarm();
    });
  }
}
