// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import * as S from "./schema.js";

// --- Strict Whitelisted Anti-Relay Signaling Frames ---
export const SIGNAL_MAX_FRAME_BYTES = 4096;
export const SIGNAL_MAX_MESSAGES_PER_MIN = 30;
export const SIGNAL_RATE_WINDOW_MS = 60_000;
export const SIGNAL_MAX_CANDIDATES_PER_ATTEMPT = 16;
export const SIGNAL_ACTIVE_WINDOW_MS = 30_000;
export const MAX_ROOM_CLIENTS = 8;
export const PAIRING_CLIENT_DEVICE_ID = "pairing-client";

export interface DialRequestFrame {
  type: "dial_request"; attemptId: string; ufrag: string; pwd: string; candidates?: string[];
  mode?: "direct" | "turn_relay"; turnTicket?: string;
  turnServers?: S.SignalIceServer[]; turnPolicyMode?: S.ActiveTurnPolicyMode;
  fromDeviceId?: string;
}
export interface DialAnswerFrame { type: "dial_answer"; attemptId: string; toDeviceId?: string; ufrag: string; pwd: string; candidates?: string[] }
export interface TrickleCandidateFrame { type: "trickle_candidate"; attemptId: string; toDeviceId?: string; fromDeviceId?: string; candidate: string }
export interface DialCancelFrame { type: "dial_cancel"; attemptId: string; toDeviceId?: string; fromDeviceId?: string; reason?: string }
export interface PeerStatusFrame { type: "peer_status"; role?: "hub" | "client"; deviceId?: string; online?: boolean; roomEpoch?: number }
export interface IceConfigFrame { type: "ice_config"; roomEpoch?: number; peerOnline?: boolean; expiresAt?: number; iceServers?: S.SignalIceServer[] }
export type SignalControlFrame =
  | DialRequestFrame | DialAnswerFrame | TrickleCandidateFrame | DialCancelFrame | PeerStatusFrame | IceConfigFrame;
export type FrameParseResult =
  | { ok: true; kind: "ping" }
  | { ok: true; kind: "frame"; frame: SignalControlFrame }
  | { ok: false; reason: "binary_not_allowed" | "message_too_big" | "invalid_frame" };

const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const isClean = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length >= 1 && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
const cleanText = (max: number) => E.textMatching(v => isClean(v, max));
const attemptId = E.textMatching(v => /^[A-Za-z0-9._-]{1,64}$/.test(v) && !PROTO_KEYS.has(v));
const toDeviceId = E.optional(E.identifierReader);
const candidates = E.optional<string[]>((v, p) =>
  Array.isArray(v) && v.length <= SIGNAL_MAX_CANDIDATES_PER_ATTEMPT && v.every(c => isClean(c, 512))
    ? { ok: true, value: v } : E.rejected("invalid_value", p),
);
const kpt1 = E.sealedTokenReader("kpt1");
const dialBase = { attemptId, ufrag: cleanText(128), pwd: cleanText(256), candidates };
const rawDialRequestReader = E.strictObject<Omit<DialRequestFrame, "fromDeviceId" | "turnServers" | "turnPolicyMode">>({
  type: E.oneOf("dial_request"), ...dialBase,
  mode: E.optional(E.oneOf<"direct" | "turn_relay">("direct", "turn_relay")),
  turnTicket: E.optional(kpt1),
});
const dialRequestReader: E.Reader<Omit<DialRequestFrame, "fromDeviceId" | "turnServers" | "turnPolicyMode">> = (input, path) => {
  const res = rawDialRequestReader(input, path);
  if (!res.ok) return res;
  const isTurn = res.value.mode === "turn_relay";
  if (isTurn && !res.value.turnTicket) return E.rejected("missing_field", [...path, "turnTicket"]);
  if (!isTurn && res.value.turnTicket !== undefined) return E.rejected("invalid_value", [...path, "turnTicket"]);
  return res;
};
const frameReader = E.taggedUnion<SignalControlFrame>("type", {
  dial_request: dialRequestReader,
  dial_answer: E.strictObject<DialAnswerFrame>({ type: E.oneOf("dial_answer"), toDeviceId, ...dialBase }),
  trickle_candidate: E.strictObject<Omit<TrickleCandidateFrame, "fromDeviceId">>({ type: E.oneOf("trickle_candidate"), attemptId, toDeviceId, candidate: cleanText(512) }),
  dial_cancel: E.strictObject<Omit<DialCancelFrame, "fromDeviceId">>({ type: E.oneOf("dial_cancel"), attemptId, toDeviceId, reason: E.optional(cleanText(64)) }),
  peer_status: E.strictObject<{ type: "peer_status" }>({ type: E.oneOf("peer_status") }),
  ice_config: E.strictObject<{ type: "ice_config" }>({ type: E.oneOf("ice_config") }),
});
export function parseIncomingSignalMessage(raw: string | ArrayBuffer | ArrayBufferView): FrameParseResult {
  if (typeof raw !== "string") return { ok: false, reason: "binary_not_allowed" };
  if (raw === "ping") return { ok: true, kind: "ping" };
  if (E.utf8Encode(raw).byteLength > SIGNAL_MAX_FRAME_BYTES) return { ok: false, reason: "message_too_big" };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { ok: false, reason: "invalid_frame" }; }
  const res = frameReader(parsed, []);
  return res.ok ? { ok: true, kind: "frame", frame: res.value } : { ok: false, reason: "invalid_frame" };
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
  recentHubNonces?: Array<[string, number]>;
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
export type SignalRoomStorageTx = E.CfDurableObjectTransaction;
export type SignalRoomStorage = E.CfDurableObjectStorage;
export interface SignalRoomHost {
  readonly storage: SignalRoomStorage; acceptWebSocket(ws: SignalWebSocket, tags: string[]): void;
  getWebSockets(tag?: string): SignalWebSocket[]; blockConcurrencyWhile<T>(op: () => Promise<T>): Promise<T>;
  now(): number; getIceConfig(now: number): S.SignalIceConfig;
  unsealTurnTicket?(ticket: string, now: number): Promise<S.SealedTurnTicketPayload>;
  onPairingClosed?(ipHash: string, sessionId: string, now: number): Promise<void> | void;
}
export interface ConnectPeerParams {
  kind: "room" | "pairing"; role: "hub" | "client"; roomId: string; hubId: string; spkiSHA256: string;
  deviceId?: string; deviceHash: string; grantGeneration: number; roomEpoch: number; clusterEpoch: number; exp: number;
  hubProofNonce?: { nonce: string; expiresAt: number };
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
const closeAll = (list: SignalWebSocket[], code: number, reason: string) => { for (const ws of list) safeClose(ws, code, reason); };
const clearDial = (s: SignalSocketAttachment) => { s.dialExp = s.dialAttemptId = undefined; };
const peerStatus = (role: "hub" | "client", online: boolean, extra?: { roomEpoch?: number; deviceId?: string }) =>
  ({ type: "peer_status" as const, role, online, ...extra });
const PARSE_CLOSE = {
  binary_not_allowed: S.WS_CLOSE_BINARY_NOT_ALLOWED,
  message_too_big: S.WS_CLOSE_MESSAGE_TOO_BIG,
  invalid_frame: S.WS_CLOSE_INVALID_FRAME,
} as const;
function rejectPending(ws: SignalWebSocket, code: number, reason: string) {
  try { ws.accept?.(); } catch { /* accepted */ }
  safeClose(ws, code, reason);
  return { accepted: false as const, closeCode: code, closeReason: reason };
}
function readAttachment(ws: SignalWebSocket): SignalSocketAttachment | undefined {
  const a = ws.deserializeAttachment();
  if (!E.isRecord(a) || a.v !== 1 || (a.kind !== "room" && a.kind !== "pairing") || (a.role !== "hub" && a.role !== "client")) return;
  if (!["roomId", "deviceHash"].every(k => typeof a[k] === "string")) return;
  if (!["grantGeneration", "roomEpoch", "clusterEpoch", "exp", "winStart", "msgCount"].every(k => typeof a[k] === "number")) return;
  return E.isRecord(a.attempts) ? (a as unknown as SignalSocketAttachment) : undefined;
}
function isRevoked(meta: PersistedRoomMeta, s: SignalSocketAttachment, now: number): boolean {
  if (s.roomEpoch < meta.minRoomEpoch) return true;
  if (s.role !== "client") return false;
  const key = S.deriveSignalGrantRevocationKey(s.deviceHash, s.grantGeneration);
  const exp = Object.hasOwn(meta.revokedGrants, key) ? meta.revokedGrants[key] : undefined;
  return exp !== undefined && exp > now;
}
function pruneRevoked(grants: Record<string, number>, now: number) {
  const kept: Record<string, number> = {};
  let earliest = Infinity;
  let dirty = false;
  for (const [k, exp] of Object.entries(grants)) {
    if (exp > now) {
      kept[k] = exp;
      earliest = Math.min(earliest, exp);
    } else dirty = true;
  }
  return { kept, earliest, dirty };
}
const makeAttachment = (p: ConnectPeerParams, now: number, exp: number, deviceId?: string): SignalSocketAttachment => ({
  v: 1, kind: p.kind, role: p.role, roomId: p.roomId, ...(deviceId ? { deviceId } : {}),
  deviceHash: p.deviceHash, grantGeneration: p.kind === "pairing" ? 1 : p.grantGeneration,
  roomEpoch: p.kind === "pairing" ? 1 : p.roomEpoch, clusterEpoch: p.kind === "pairing" ? 0 : p.clusterEpoch,
  exp, winStart: now, msgCount: 0, attempts: {},
});

/** Hot-path `handleMessage` performs ZERO SQLite writes (persists counters solely in `ws.serializeAttachment()`). */
export class SignalRoomEngine {
  #metaCache?: PersistedRoomMeta;
  #alarmAt?: number;
  readonly #recentHubNonces = new Map<string, number>();
  constructor(private readonly host: SignalRoomHost) {}
  #socks(tag?: string) { return this.host.getWebSockets(tag); }
  #peers(role: "hub" | "client") { return this.#socks(role === "hub" ? "role:client" : "role:hub"); }
  #hydrateHubNonces(now: number): void {
    for (const ws of this.#socks("role:hub")) {
      const att = readAttachment(ws);
      if (!Array.isArray(att?.recentHubNonces)) continue;
      for (const entry of att.recentHubNonces) {
        if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number" && entry[1] > now) {
          const prev = this.#recentHubNonces.get(entry[0]) ?? 0;
          if (entry[1] > prev) this.#recentHubNonces.set(entry[0], entry[1]);
        }
      }
    }
    for (const [n, exp] of this.#recentHubNonces) if (exp <= now) this.#recentHubNonces.delete(n);
  }
  consumeHubProofNonce(nonce: string, expiresAt: number, now = this.host.now()): boolean {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false;
    this.#hydrateHubNonces(now);
    const existing = this.#recentHubNonces.get(nonce);
    if (existing !== undefined && existing > now) return false;
    this.#recentHubNonces.set(nonce, expiresAt);
    while (this.#recentHubNonces.size > 64) {
      const oldest = this.#recentHubNonces.keys().next().value;
      if (oldest === undefined) break;
      this.#recentHubNonces.delete(oldest);
    }
    return true;
  }
  #snapshotRecentHubNonces(now: number): Array<[string, number]> | undefined {
    this.#hydrateHubNonces(now);
    if (!this.#recentHubNonces.size) return undefined;
    return Array.from(this.#recentHubNonces.entries()).slice(-8);
  }
  async #readMeta(): Promise<PersistedRoomMeta> {
    return (this.#metaCache ??= (await this.host.storage.get<PersistedRoomMeta>(ROOM_META_KEY)) ?? defaultMeta());
  }
  async #txMeta<T>(fn: (cur: PersistedRoomMeta, tx: SignalRoomStorageTx) => Promise<{ meta: PersistedRoomMeta; save?: boolean; out: T }>): Promise<T> {
    let res!: { meta: PersistedRoomMeta; save?: boolean; out: T };
    await this.host.storage.transaction(async tx => {
      res = await fn((await tx.get<PersistedRoomMeta>(ROOM_META_KEY)) ?? defaultMeta(), tx);
      if (res.save) await tx.put(ROOM_META_KEY, res.meta);
    });
    this.#metaCache = res.meta;
    return res.out;
  }
  async #scheduleEarlier(deadline: number): Promise<void> {
    if (!Number.isSafeInteger(deadline) || deadline <= 0 || (this.#alarmAt !== undefined && this.#alarmAt <= deadline)) return;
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
    const computedHash = await E.sha256(E.utf8Encode(inviteProof));
    return this.host.storage.transaction(async tx => {
      const s = await tx.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
      if (!s) return { ok: false, code: "pairing_session_not_found" };
      if (s.expiresAt <= now) return { ok: false, code: "pairing_session_expired" };
      if (s.clientJoined) return { ok: false, code: "pairing_slot_taken" };
      if (!E.constantTimeEqual(computedHash, E.hexDecode(s.joinSecretHash))) return { ok: false, code: "invalid_invite_proof" };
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
    closeAll(this.#socks(), S.WS_CLOSE_PAIRING_EXPIRED, "pairing_expired");
    this.#alarmAt = undefined;
    await this.host.storage.deleteAlarm();
    await this.host.storage.deleteAll();
    await this.host.onPairingClosed?.(session.ipHash, session.sessionId, now);
  }
  async revoke(cmd: RoomRevokeCommand, now = this.host.now()): Promise<RoomRevokeResult> {
    const { meta: nextMeta, nextAlarm } = await this.#txMeta(async (cur, tx) => {
      const { kept, earliest } = pruneRevoked(cur.revokedGrants, now);
      let alarm = earliest;
      if (cmd.target && cmd.target.expiresAt > now) {
        const key = S.deriveSignalGrantRevocationKey(cmd.target.deviceHash, cmd.target.grantGeneration);
        const prev = Object.hasOwn(kept, key) ? kept[key]! : 0;
        kept[key] = Math.max(prev, cmd.target.expiresAt);
        alarm = Math.min(alarm, kept[key]!);
      }
      let minRoomEpoch = cur.minRoomEpoch;
      if (cmd.bumpRoomEpoch) minRoomEpoch = Math.max(minRoomEpoch, cmd.hubRoomEpoch ?? minRoomEpoch) + 1;
      if (cmd.minRoomEpoch !== undefined) minRoomEpoch = Math.max(minRoomEpoch, cmd.minRoomEpoch);
      const meta = { maxClusterEpoch: cur.maxClusterEpoch, minRoomEpoch, revokedGrants: kept };
      if (Number.isFinite(alarm)) await tx.setAlarm(alarm);
      return { meta, save: true, out: { meta, nextAlarm: alarm } };
    });
    if (Number.isFinite(nextAlarm)) this.#alarmAt = Math.min(this.#alarmAt ?? Infinity, nextAlarm);
    const kick = this.#socks().filter(ws => {
      const s = readAttachment(ws);
      return s?.kind === "room" && isRevoked(nextMeta, s, now);
    });
    closeAll(kick, S.WS_CLOSE_GRANT_REVOKED, "grant_revoked");
    return { minRoomEpoch: nextMeta.minRoomEpoch, kickedCount: kick.length };
  }
  async connectWebSocket(ws: SignalWebSocket, p: ConnectPeerParams): Promise<{ accepted: boolean; closeCode?: number; closeReason?: string }> {
    const now = this.host.now();
    if (p.exp <= now) return rejectPending(ws, S.WS_CLOSE_TOKEN_EXPIRED, "token_expired");
    return p.kind === "pairing" ? this.#connectPairing(ws, p, now) : this.#connectRoom(ws, p, now);
  }
  async #acceptAndInit(ws: SignalWebSocket, tags: string[], state: SignalSocketAttachment, minRoomEpoch: number, now: number) {
    this.host.acceptWebSocket(ws, tags);
    ws.serializeAttachment(state);
    await this.#scheduleEarlier(state.exp);
    const effective = Math.max(state.roomEpoch, minRoomEpoch);
    const peers = this.#peers(state.role);
    this.#sendIce(ws, effective, peers.length > 0, now);
    const status = peerStatus(state.role, true, state.role === "hub" ? { roomEpoch: effective } : { deviceId: state.deviceId });
    for (const peer of peers) safeSend(peer, status);
    return { accepted: true as const };
  }
  #sendIce(ws: SignalWebSocket, roomEpoch: number, peerOnline: boolean, now: number) {
    const ice = this.host.getIceConfig(now);
    safeSend(ws, { type: "ice_config", roomEpoch, peerOnline, ...(ice.expiresAt !== undefined ? { expiresAt: ice.expiresAt } : {}), iceServers: ice.iceServers });
  }
  async #connectPairing(ws: SignalWebSocket, p: ConnectPeerParams, now: number) {
    const s = await this.host.storage.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
    if (!s || s.expiresAt <= now) return rejectPending(ws, S.WS_CLOSE_PAIRING_EXPIRED, "pairing_expired");
    if (s.hubId !== p.hubId || s.spkiSHA256 !== p.spkiSHA256 || (p.role === "client" && (!s.clientJoined || s.clientDeviceHash !== p.deviceHash))) {
      return rejectPending(ws, S.WS_CLOSE_GRANT_REVOKED, "grant_revoked");
    }
    const roleTag = `role:${p.role}`;
    closeAll(this.#socks(roleTag), S.WS_CLOSE_SESSION_REPLACED, "session_replaced");
    const cli = p.role === "client";
    return this.#acceptAndInit(
      ws, cli ? [roleTag, `device:${PAIRING_CLIENT_DEVICE_ID}`] : [roleTag],
      makeAttachment(p, now, Math.min(p.exp, s.expiresAt), cli ? PAIRING_CLIENT_DEVICE_ID : undefined), 1, now,
    );
  }
  async #connectRoom(ws: SignalWebSocket, p: ConnectPeerParams, now: number) {
    let meta = await this.#readMeta();
    const state = makeAttachment(p, now, p.exp, p.role === "client" ? p.deviceId : undefined);
    if (isRevoked(meta, state, now)) return rejectPending(ws, S.WS_CLOSE_GRANT_REVOKED, "grant_revoked");
    if (p.role === "hub") {
      if (p.clusterEpoch < meta.maxClusterEpoch) return rejectPending(ws, S.WS_CLOSE_STALE_CLUSTER_EPOCH, "stale_cluster_epoch");
      if (p.clusterEpoch > meta.maxClusterEpoch) {
        const stale = await this.#txMeta(async cur => p.clusterEpoch < cur.maxClusterEpoch
          ? { meta: cur, out: true }
          : { meta: { ...cur, maxClusterEpoch: p.clusterEpoch }, save: true, out: false });
        meta = this.#metaCache!;
        if (stale) return rejectPending(ws, S.WS_CLOSE_STALE_CLUSTER_EPOCH, "stale_cluster_epoch");
      }
      closeAll(this.#socks("role:hub"), S.WS_CLOSE_SESSION_REPLACED, "session_replaced");
      const recent = this.#snapshotRecentHubNonces(now);
      if (recent) state.recentHubNonces = recent;
      return this.#acceptAndInit(ws, ["role:hub"], state, meta.minRoomEpoch, now);
    }
    const deviceTag = `device:${p.deviceId!}`;
    const existing = this.#socks(deviceTag);
    if (this.#socks("role:client").filter(s => !existing.includes(s)).length >= MAX_ROOM_CLIENTS) return rejectPending(ws, S.WS_CLOSE_ROOM_FULL, "room_full");
    closeAll(existing, S.WS_CLOSE_SESSION_REPLACED, "session_replaced");
    return this.#acceptAndInit(ws, ["role:client", deviceTag], state, meta.minRoomEpoch, now);
  }
  async handleMessage(ws: SignalWebSocket, raw: string | ArrayBuffer | ArrayBufferView): Promise<void> {
    const parsed = parseIncomingSignalMessage(raw);
    if (!parsed.ok) return safeClose(ws, PARSE_CLOSE[parsed.reason], parsed.reason);
    if (parsed.kind === "ping") return void (ws.send("pong"));
    const now = this.host.now();
    const state = readAttachment(ws);
    if (!state) return safeClose(ws, S.WS_CLOSE_INVALID_FRAME, "invalid_frame");
    if (now >= state.exp) {
      const pairing = state.kind === "pairing";
      return safeClose(ws, pairing ? S.WS_CLOSE_PAIRING_EXPIRED : S.WS_CLOSE_TOKEN_EXPIRED, pairing ? "pairing_expired" : "token_expired");
    }
    const meta = state.kind === "room" ? await this.#readMeta() : undefined;
    if (meta && isRevoked(meta, state, now)) return safeClose(ws, S.WS_CLOSE_GRANT_REVOKED, "grant_revoked");
    if (now - state.winStart >= SIGNAL_RATE_WINDOW_MS) {
      state.winStart = now;
      state.msgCount = 0;
    }
    const closeSaved = (code: number, reason: string) => {
      ws.serializeAttachment(state);
      safeClose(ws, code, reason);
    };
    if (++state.msgCount > SIGNAL_MAX_MESSAGES_PER_MIN) return closeSaved(S.WS_CLOSE_RATE_LIMITED, "rate_limited");
    const frame = parsed.frame;
    if ((frame.type === "dial_request" && state.role !== "client") || (frame.type === "dial_answer" && state.role !== "hub")) {
      return closeSaved(S.WS_CLOSE_INVALID_FRAME, "invalid_frame");
    }
    if (frame.type === "trickle_candidate") {
      const hasAttempt = Object.hasOwn(state.attempts, frame.attemptId);
      const rawCount = hasAttempt ? state.attempts[frame.attemptId] : 0;
      const count = typeof rawCount === "number" && Number.isSafeInteger(rawCount) && rawCount >= 0 ? rawCount : 0;
      if (count >= SIGNAL_MAX_CANDIDATES_PER_ATTEMPT) return ws.serializeAttachment(state);
      const keys = Object.keys(state.attempts);
      if (!hasAttempt && keys.length >= MAX_TRACKED_ATTEMPTS) delete state.attempts[keys[0]!];
      Object.defineProperty(state.attempts, frame.attemptId, { value: count + 1, writable: true, enumerable: true, configurable: true });
    } else if (frame.type === "dial_request") {
      state.dialExp = Math.min(state.exp, now + SIGNAL_ACTIVE_WINDOW_MS);
      state.dialAttemptId = frame.attemptId;
    } else if (frame.type === "dial_cancel" && state.role === "client" && state.dialAttemptId === frame.attemptId) clearDial(state);
    ws.serializeAttachment(state);
    const effective = Math.max(state.roomEpoch, meta?.minRoomEpoch ?? 1);
    if (frame.type === "ice_config") return this.#sendIce(ws, effective, this.#peers(state.role).length > 0, now);
    if (frame.type === "peer_status") {
      return safeSend(ws, state.role === "client"
        ? peerStatus("hub", this.#socks("role:hub").length > 0, { roomEpoch: effective })
        : peerStatus("client", this.#socks("role:client").length > 0));
    }
    if (frame.type === "dial_request") {
      await this.#scheduleEarlier(state.dialExp!);
      if (!this.#socks("role:hub").length) return safeSend(ws, peerStatus("hub", false, { roomEpoch: effective }));
      if (frame.mode === "turn_relay") {
        if (state.kind !== "room" || !frame.turnTicket || !this.host.unsealTurnTicket) {
          return closeSaved(S.WS_CLOSE_INVALID_FRAME, "invalid_turn_ticket");
        }
        let ticket: S.SealedTurnTicketPayload;
        try {
          ticket = await this.host.unsealTurnTicket(frame.turnTicket, now);
        } catch (err) {
          if (err instanceof S.SignalError && err.code === "token_expired") {
            clearDial(state);
            ws.serializeAttachment(state);
            return safeSend(ws, { type: "dial_cancel", attemptId: frame.attemptId, reason: "turn_ticket_expired" });
          }
          return closeSaved(S.WS_CLOSE_INVALID_FRAME, "invalid_turn_ticket");
        }
        if (ticket.roomId !== state.roomId || ticket.deviceId !== state.deviceId || ticket.deviceHash !== state.deviceHash) {
          return closeSaved(S.WS_CLOSE_INVALID_FRAME, "invalid_turn_ticket");
        }
        const { turnTicket: _stripped, ...rest } = frame;
        this.#forwardPeer(state, { ...rest, mode: "turn_relay", turnServers: ticket.iceServers, turnPolicyMode: ticket.policyMode });
        return;
      }
    }
    this.#forwardPeer(state, frame);
  }
  #clientTargets(kind: "room" | "pairing", toDeviceId?: string): SignalWebSocket[] {
    return toDeviceId ? this.#socks(`device:${toDeviceId}`) : kind === "pairing" ? this.#socks("role:client") : [];
  }
  #forwardPeer(sender: SignalSocketAttachment, frame: SignalControlFrame): void {
    if (sender.role === "client") {
      for (const hub of this.#socks("role:hub")) safeSend(hub, { ...frame, fromDeviceId: sender.deviceId });
      return;
    }
    for (const target of this.#clientTargets(sender.kind, "toDeviceId" in frame ? frame.toDeviceId : undefined)) {
      if (frame.type === "dial_answer") {
        const ts = readAttachment(target);
        if (ts?.dialAttemptId === frame.attemptId) {
          clearDial(ts);
          target.serializeAttachment(ts);
        }
      }
      safeSend(target, frame);
    }
  }
  handleClose(ws: SignalWebSocket): void {
    const s = readAttachment(ws);
    if (!s) return;
    const tag = s.role === "hub" ? "role:hub" : s.deviceId ? `device:${s.deviceId}` : undefined;
    if (!tag || this.#socks(tag).some(x => x !== ws)) return;
    const msg = peerStatus(s.role, false, s.role === "client" ? { deviceId: s.deviceId } : undefined);
    for (const p of this.#peers(s.role)) safeSend(p, msg);
  }
  async handleAlarm(): Promise<void> {
    await this.host.blockConcurrencyWhile(async () => {
      const now = this.host.now();
      this.#alarmAt = undefined;
      const pairing = await this.host.storage.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
      if (pairing && now >= pairing.expiresAt) return this.#teardownPairing(pairing, now);
      let nextAlarm = pairing ? pairing.expiresAt : Infinity;
      for (const ws of this.#socks()) {
        const s = readAttachment(ws);
        if (!s) continue;
        if (now >= s.exp) {
          safeClose(ws, S.WS_CLOSE_TOKEN_EXPIRED, "token_expired");
          continue;
        }
        nextAlarm = Math.min(nextAlarm, s.exp);
        if (s.dialExp !== undefined && now >= s.dialExp) {
          const id = s.dialAttemptId;
          clearDial(s);
          ws.serializeAttachment(s);
          if (id) safeSend(ws, { type: "dial_cancel", attemptId: id, reason: "signal_window_timeout" });
        } else if (s.dialExp !== undefined) nextAlarm = Math.min(nextAlarm, s.dialExp);
      }
      const meta = await this.host.storage.get<PersistedRoomMeta>(ROOM_META_KEY);
      const pruned = meta && pruneRevoked(meta.revokedGrants, now);
      if (pruned) nextAlarm = Math.min(nextAlarm, pruned.earliest);
      if (meta && pruned?.dirty) await this.host.storage.put(ROOM_META_KEY, this.#metaCache = { ...meta, revokedGrants: pruned.kept });
      if (Number.isFinite(nextAlarm)) await this.#scheduleEarlier(nextAlarm);
      else await this.host.storage.deleteAlarm();
    });
  }
}
