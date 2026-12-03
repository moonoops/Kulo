// SPDX-License-Identifier: Apache-2.0
import { constantTimeEqual, hexDecode, sha256, utf8Encode } from "./base64.js";
import {
  WS_CLOSE_BINARY_NOT_ALLOWED, WS_CLOSE_GRANT_REVOKED, WS_CLOSE_INVALID_FRAME,
  WS_CLOSE_MESSAGE_TOO_BIG, WS_CLOSE_PAIRING_EXPIRED, WS_CLOSE_RATE_LIMITED,
  WS_CLOSE_ROOM_FULL, WS_CLOSE_SESSION_REPLACED, WS_CLOSE_STALE_CLUSTER_EPOCH,
  WS_CLOSE_TOKEN_EXPIRED,
} from "./errors.js";
import type { SignalIceConfig } from "./ice-config.js";
import { deriveSignalGrantRevocationKey } from "./sealed-token.js";
import {
  parseIncomingSignalMessage, SIGNAL_ACTIVE_WINDOW_MS, SIGNAL_MAX_CANDIDATES_PER_ATTEMPT,
  SIGNAL_MAX_MESSAGES_PER_MIN, SIGNAL_RATE_WINDOW_MS,
} from "./signal-frames.js";

export const MAX_ROOM_CLIENTS = 8;
export const PAIRING_CLIENT_DEVICE_ID = "pairing-client";
const MAX_TRACKED_ATTEMPTS = 6;
const ROOM_META_KEY = "room_meta";
const PAIRING_SESSION_KEY = "pairing_session";

export interface SignalSocketAttachment {
  v: 1;
  kind: "room" | "pairing";
  role: "hub" | "client";
  roomId: string;
  deviceId?: string;
  deviceHash: string;
  grantGeneration: number;
  roomEpoch: number;
  clusterEpoch: number;
  exp: number;
  winStart: number;
  msgCount: number;
  attempts: Record<string, number>;
  dialExp?: number;
  dialAttemptId?: string;
}

export interface PersistedRoomMeta {
  maxClusterEpoch: number;
  minRoomEpoch: number;
  revokedGrants: Record<string, number>;
}

export interface PersistedPairingSession {
  sessionId: string;
  hubId: string;
  spkiSHA256: string;
  joinSecretHash: string;
  ipHash: string;
  createdAt: number;
  expiresAt: number;
  clientJoined: boolean;
  clientDeviceHash?: string;
}

export interface SignalWebSocket {
  accept?(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface SignalRoomStorageTx {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  setAlarm(time: number): Promise<void>;
}

export interface SignalRoomStorage extends SignalRoomStorageTx {
  delete?(key: string): Promise<boolean>;
  deleteAll(): Promise<void>;
  deleteAlarm(): Promise<void>;
  transaction<T>(operation: (tx: SignalRoomStorageTx) => Promise<T>): Promise<T>;
}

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
  kind: "room" | "pairing";
  role: "hub" | "client";
  roomId: string;
  hubId: string;
  spkiSHA256: string;
  deviceId?: string;
  deviceHash: string;
  grantGeneration: number;
  roomEpoch: number;
  clusterEpoch: number;
  exp: number;
}

export interface RoomRevokeCommand {
  target?: { deviceHash: string; grantGeneration: number; expiresAt: number };
  bumpRoomEpoch?: boolean;
  minRoomEpoch?: number;
  hubRoomEpoch?: number;
}

export interface RoomRevokeResult {
  minRoomEpoch: number;
  kickedCount: number;
}

export type PairingJoinOutcome =
  | { ok: true; hubId: string; spkiSHA256: string; expiresAt: number }
  | { ok: false; code: "pairing_session_not_found" | "pairing_session_expired" | "pairing_slot_taken" | "invalid_invite_proof" };

function defaultRoomMeta(): PersistedRoomMeta {
  return { maxClusterEpoch: 0, minRoomEpoch: 1, revokedGrants: {} };
}

function safeSend(ws: SignalWebSocket, payload: object): void {
  try {
    ws.send(JSON.stringify(payload));
  } catch { /* socket closing */ }
}

function safeClose(ws: SignalWebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch { /* socket already closed */ }
}

function rejectPendingSocket(ws: SignalWebSocket, code: number, reason: string): { accepted: false; closeCode: number; closeReason: string } {
  try {
    ws.accept?.();
  } catch { /* already accepted */ }
  safeClose(ws, code, reason);
  return { accepted: false, closeCode: code, closeReason: reason };
}

function isAttachment(value: unknown): value is SignalSocketAttachment {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const a = value as Record<string, unknown>;
  return a.v === 1
    && (a.kind === "room" || a.kind === "pairing")
    && (a.role === "hub" || a.role === "client")
    && typeof a.roomId === "string"
    && typeof a.deviceHash === "string"
    && typeof a.grantGeneration === "number"
    && typeof a.roomEpoch === "number"
    && typeof a.clusterEpoch === "number"
    && typeof a.exp === "number"
    && typeof a.winStart === "number"
    && typeof a.msgCount === "number"
    && a.attempts !== null && typeof a.attempts === "object" && !Array.isArray(a.attempts);
}

function readAttachment(ws: SignalWebSocket): SignalSocketAttachment | undefined {
  const raw = ws.deserializeAttachment();
  return isAttachment(raw) ? raw : undefined;
}

function isGrantRevokedInMeta(meta: PersistedRoomMeta, state: SignalSocketAttachment, now: number): boolean {
  if (state.roomEpoch < meta.minRoomEpoch) return true;
  if (state.role !== "client") return false;
  const key = deriveSignalGrantRevocationKey(state.deviceHash, state.grantGeneration);
  const exp = meta.revokedGrants[key];
  return exp !== undefined && exp > now;
}

/**
 * Hibernation-safe room & 10-minute pairing state machine.
 * Hot-path `handleMessage` performs ZERO SQLite writes (persists counters solely in `ws.serializeAttachment()`).
 */
export class SignalRoomEngine {
  #metaCache?: PersistedRoomMeta;
  #alarmScheduledAt?: number;

  constructor(private readonly host: SignalRoomHost) {}

  async #readRoomMeta(): Promise<PersistedRoomMeta> {
    if (this.#metaCache) return this.#metaCache;
    const stored = await this.host.storage.get<PersistedRoomMeta>(ROOM_META_KEY);
    this.#metaCache = stored ?? defaultRoomMeta();
    return this.#metaCache;
  }

  async #scheduleAlarmEarlier(deadline: number): Promise<void> {
    if (!Number.isSafeInteger(deadline) || deadline <= 0) return;
    if (this.#alarmScheduledAt !== undefined && this.#alarmScheduledAt <= deadline) return;
    this.#alarmScheduledAt = deadline;
    await this.host.storage.setAlarm(deadline);
  }

  async initPairingSession(session: Omit<PersistedPairingSession, "clientJoined">): Promise<void> {
    await this.host.storage.transaction(async tx => {
      const existing = await tx.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
      if (existing && existing.expiresAt > session.createdAt) {
        throw new Error("pairing_session_collision");
      }
      const record: PersistedPairingSession = { ...session, clientJoined: false };
      await tx.put(PAIRING_SESSION_KEY, record);
      await tx.setAlarm(session.expiresAt);
    });
    this.#alarmScheduledAt = session.expiresAt;
  }

  async joinPairingSession(inviteProof: string, deviceHash: string, now = this.host.now()): Promise<PairingJoinOutcome> {
    const computedHash = await sha256(utf8Encode(inviteProof));
    return this.host.storage.transaction(async tx => {
      const session = await tx.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
      if (!session) return { ok: false, code: "pairing_session_not_found" };
      if (session.expiresAt <= now) return { ok: false, code: "pairing_session_expired" };
      if (session.clientJoined) return { ok: false, code: "pairing_slot_taken" };
      const expectedBytes = hexDecode(session.joinSecretHash);
      if (!constantTimeEqual(computedHash, expectedBytes)) return { ok: false, code: "invalid_invite_proof" };
      const updated: PersistedPairingSession = { ...session, clientJoined: true, clientDeviceHash: deviceHash };
      await tx.put(PAIRING_SESSION_KEY, updated);
      return { ok: true, hubId: session.hubId, spkiSHA256: session.spkiSHA256, expiresAt: session.expiresAt };
    });
  }

  async cancelPairingSession(expectedHubId: string, now = this.host.now()): Promise<boolean> {
    const session = await this.host.storage.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
    if (!session || session.hubId !== expectedHubId) return false;
    for (const ws of this.host.getWebSockets()) {
      safeClose(ws, WS_CLOSE_PAIRING_EXPIRED, "pairing_expired");
    }
    this.#alarmScheduledAt = undefined;
    await this.host.storage.deleteAlarm();
    await this.host.storage.deleteAll();
    await this.host.onPairingClosed?.(session.ipHash, session.sessionId, now);
    return true;
  }

  async revoke(command: RoomRevokeCommand, now = this.host.now()): Promise<RoomRevokeResult> {
    let nextMeta!: PersistedRoomMeta;
    let nextAlarm: number | undefined;
    await this.host.storage.transaction(async tx => {
      const meta = (await tx.get<PersistedRoomMeta>(ROOM_META_KEY)) ?? defaultRoomMeta();
      const pruned: Record<string, number> = {};
      for (const [key, exp] of Object.entries(meta.revokedGrants)) {
        if (exp > now) {
          pruned[key] = exp;
          nextAlarm = nextAlarm === undefined ? exp : Math.min(nextAlarm, exp);
        }
      }
      if (command.target && command.target.expiresAt > now) {
        const key = deriveSignalGrantRevocationKey(command.target.deviceHash, command.target.grantGeneration);
        const existing = pruned[key] ?? 0;
        const exp = Math.max(existing, command.target.expiresAt);
        pruned[key] = exp;
        nextAlarm = nextAlarm === undefined ? exp : Math.min(nextAlarm, exp);
      }
      let minRoomEpoch = meta.minRoomEpoch;
      if (command.bumpRoomEpoch) {
        minRoomEpoch = Math.max(minRoomEpoch, command.hubRoomEpoch ?? minRoomEpoch) + 1;
      }
      if (command.minRoomEpoch !== undefined) {
        minRoomEpoch = Math.max(minRoomEpoch, command.minRoomEpoch);
      }
      nextMeta = { maxClusterEpoch: meta.maxClusterEpoch, minRoomEpoch, revokedGrants: pruned };
      await tx.put(ROOM_META_KEY, nextMeta);
      if (nextAlarm !== undefined) await tx.setAlarm(nextAlarm);
    });
    this.#metaCache = nextMeta;
    if (nextAlarm !== undefined) {
      this.#alarmScheduledAt = this.#alarmScheduledAt === undefined ? nextAlarm : Math.min(this.#alarmScheduledAt, nextAlarm);
    }

    let kickedCount = 0;
    for (const ws of this.host.getWebSockets()) {
      const state = readAttachment(ws);
      if (!state || state.kind !== "room") continue;
      if (isGrantRevokedInMeta(nextMeta, state, now)) {
        safeClose(ws, WS_CLOSE_GRANT_REVOKED, "grant_revoked");
        kickedCount++;
      }
    }
    return { minRoomEpoch: nextMeta.minRoomEpoch, kickedCount };
  }

  async connectWebSocket(ws: SignalWebSocket, params: ConnectPeerParams): Promise<{ accepted: boolean; closeCode?: number; closeReason?: string }> {
    const now = this.host.now();
    if (params.exp <= now) {
      return rejectPendingSocket(ws, WS_CLOSE_TOKEN_EXPIRED, "token_expired");
    }

    if (params.kind === "pairing") {
      return this.#connectPairingSocket(ws, params, now);
    }
    return this.#connectRoomSocket(ws, params, now);
  }

  async #connectPairingSocket(ws: SignalWebSocket, params: ConnectPeerParams, now: number) {
    const session = await this.host.storage.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
    if (!session || session.expiresAt <= now) {
      return rejectPendingSocket(ws, WS_CLOSE_PAIRING_EXPIRED, "pairing_expired");
    }
    if (session.hubId !== params.hubId || session.spkiSHA256 !== params.spkiSHA256) {
      return rejectPendingSocket(ws, WS_CLOSE_GRANT_REVOKED, "grant_revoked");
    }
    if (params.role === "client" && (!session.clientJoined || session.clientDeviceHash !== params.deviceHash)) {
      return rejectPendingSocket(ws, WS_CLOSE_GRANT_REVOKED, "grant_revoked");
    }

    const roleTag = `role:${params.role}`;
    for (const prev of this.host.getWebSockets(roleTag)) {
      safeClose(prev, WS_CLOSE_SESSION_REPLACED, "session_replaced");
    }
    const deviceId = params.role === "client" ? PAIRING_CLIENT_DEVICE_ID : undefined;
    const tags = params.role === "client" ? [roleTag, `device:${PAIRING_CLIENT_DEVICE_ID}`] : [roleTag];
    const attachment: SignalSocketAttachment = {
      v: 1,
      kind: "pairing",
      role: params.role,
      roomId: params.roomId,
      ...(deviceId ? { deviceId } : {}),
      deviceHash: params.deviceHash,
      grantGeneration: 1,
      roomEpoch: 1,
      clusterEpoch: 0,
      exp: Math.min(params.exp, session.expiresAt),
      winStart: now,
      msgCount: 0,
      attempts: {},
    };
    this.host.acceptWebSocket(ws, tags);
    ws.serializeAttachment(attachment);
    await this.#scheduleAlarmEarlier(attachment.exp);
    this.#sendInitialFrames(ws, attachment, 1, now);
    return { accepted: true };
  }

  async #connectRoomSocket(ws: SignalWebSocket, params: ConnectPeerParams, now: number) {
    let meta = await this.#readRoomMeta();
    const candidateState: SignalSocketAttachment = {
      v: 1,
      kind: "room",
      role: params.role,
      roomId: params.roomId,
      ...(params.role === "client" && params.deviceId ? { deviceId: params.deviceId } : {}),
      deviceHash: params.deviceHash,
      grantGeneration: params.grantGeneration,
      roomEpoch: params.roomEpoch,
      clusterEpoch: params.clusterEpoch,
      exp: params.exp,
      winStart: now,
      msgCount: 0,
      attempts: {},
    };

    if (isGrantRevokedInMeta(meta, candidateState, now)) {
      return rejectPendingSocket(ws, WS_CLOSE_GRANT_REVOKED, "grant_revoked");
    }

    if (params.role === "hub") {
      if (params.clusterEpoch < meta.maxClusterEpoch) {
        return rejectPendingSocket(ws, WS_CLOSE_STALE_CLUSTER_EPOCH, "stale_cluster_epoch");
      }
      if (params.clusterEpoch > meta.maxClusterEpoch) {
        let stale = false;
        await this.host.storage.transaction(async tx => {
          const current = (await tx.get<PersistedRoomMeta>(ROOM_META_KEY)) ?? defaultRoomMeta();
          if (params.clusterEpoch < current.maxClusterEpoch) {
            stale = true;
            meta = current;
            return;
          }
          meta = { ...current, maxClusterEpoch: params.clusterEpoch };
          await tx.put(ROOM_META_KEY, meta);
        });
        this.#metaCache = meta;
        if (stale) {
          return rejectPendingSocket(ws, WS_CLOSE_STALE_CLUSTER_EPOCH, "stale_cluster_epoch");
        }
      }
      for (const prevHub of this.host.getWebSockets("role:hub")) {
        safeClose(prevHub, WS_CLOSE_SESSION_REPLACED, "session_replaced");
      }
      this.host.acceptWebSocket(ws, ["role:hub"]);
      ws.serializeAttachment(candidateState);
      await this.#scheduleAlarmEarlier(candidateState.exp);
      this.#sendInitialFrames(ws, candidateState, meta.minRoomEpoch, now);
      return { accepted: true };
    }

    const deviceId = params.deviceId!;
    const deviceTag = `device:${deviceId}`;
    const existingForDevice = this.host.getWebSockets(deviceTag);
    const allClients = this.host.getWebSockets("role:client");
    const otherClients = allClients.filter(sock => !existingForDevice.includes(sock));
    if (otherClients.length >= MAX_ROOM_CLIENTS) {
      return rejectPendingSocket(ws, WS_CLOSE_ROOM_FULL, "room_full");
    }
    for (const prev of existingForDevice) {
      safeClose(prev, WS_CLOSE_SESSION_REPLACED, "session_replaced");
    }
    this.host.acceptWebSocket(ws, ["role:client", deviceTag]);
    ws.serializeAttachment(candidateState);
    await this.#scheduleAlarmEarlier(candidateState.exp);
    this.#sendInitialFrames(ws, candidateState, meta.minRoomEpoch, now);
    return { accepted: true };
  }

  #sendInitialFrames(ws: SignalWebSocket, state: SignalSocketAttachment, minRoomEpoch: number, now: number): void {
    const ice = this.host.getIceConfig(now);
    const hubs = this.host.getWebSockets("role:hub");
    const clients = this.host.getWebSockets("role:client");
    const effectiveRoomEpoch = Math.max(state.roomEpoch, minRoomEpoch);

    if (state.role === "hub") {
      safeSend(ws, {
        type: "ice_config",
        roomEpoch: effectiveRoomEpoch,
        peerOnline: clients.length > 0,
        ...(ice.expiresAt !== undefined ? { expiresAt: ice.expiresAt } : {}),
        iceServers: ice.iceServers,
      });
      for (const client of clients) {
        safeSend(client, { type: "peer_status", role: "hub", online: true, roomEpoch: effectiveRoomEpoch });
      }
    } else {
      safeSend(ws, {
        type: "ice_config",
        roomEpoch: effectiveRoomEpoch,
        peerOnline: hubs.length > 0,
        ...(ice.expiresAt !== undefined ? { expiresAt: ice.expiresAt } : {}),
        iceServers: ice.iceServers,
      });
      for (const hub of hubs) {
        safeSend(hub, { type: "peer_status", role: "client", deviceId: state.deviceId, online: true });
      }
    }
  }

  /** Hot-path message handler: ZERO SQLite writes. Uses only deserializeAttachment / serializeAttachment + getWebSockets. */
  async handleMessage(ws: SignalWebSocket, raw: string | ArrayBuffer | ArrayBufferView): Promise<void> {
    const parsed = parseIncomingSignalMessage(raw);
    if (!parsed.ok) {
      if (parsed.reason === "binary_not_allowed") safeClose(ws, WS_CLOSE_BINARY_NOT_ALLOWED, "binary_not_allowed");
      else if (parsed.reason === "message_too_big") safeClose(ws, WS_CLOSE_MESSAGE_TOO_BIG, "message_too_big");
      else safeClose(ws, WS_CLOSE_INVALID_FRAME, "invalid_frame");
      return;
    }

    // Plain-text "ping" -> "pong" fallback for non-Cloudflare runtimes (Workers answers at edge without waking DO).
    if (parsed.kind === "ping") {
      try { ws.send("pong"); } catch { /* closing */ }
      return;
    }

    const now = this.host.now();
    const state = readAttachment(ws);
    if (!state) {
      safeClose(ws, WS_CLOSE_INVALID_FRAME, "invalid_frame");
      return;
    }
    if (now >= state.exp) {
      safeClose(ws, state.kind === "pairing" ? WS_CLOSE_PAIRING_EXPIRED : WS_CLOSE_TOKEN_EXPIRED,
        state.kind === "pairing" ? "pairing_expired" : "token_expired");
      return;
    }

    let minRoomEpoch = 1;
    if (state.kind === "room") {
      const meta = await this.#readRoomMeta();
      minRoomEpoch = meta.minRoomEpoch;
      if (isGrantRevokedInMeta(meta, state, now)) {
        safeClose(ws, WS_CLOSE_GRANT_REVOKED, "grant_revoked");
        return;
      }
    }

    // Sliding/fixed 60s window rate limit (30 msg/min) persisted purely in ws.serializeAttachment().
    if (now - state.winStart >= SIGNAL_RATE_WINDOW_MS) {
      state.winStart = now;
      state.msgCount = 0;
    }
    state.msgCount += 1;
    if (state.msgCount > SIGNAL_MAX_MESSAGES_PER_MIN) {
      ws.serializeAttachment(state);
      safeClose(ws, WS_CLOSE_RATE_LIMITED, "rate_limited");
      return;
    }

    const frame = parsed.frame;
    if (frame.type === "ice_config") {
      ws.serializeAttachment(state);
      const ice = this.host.getIceConfig(now);
      const peerOnline = state.role === "hub"
        ? this.host.getWebSockets("role:client").length > 0
        : this.host.getWebSockets("role:hub").length > 0;
      safeSend(ws, {
        type: "ice_config",
        roomEpoch: Math.max(state.roomEpoch, minRoomEpoch),
        peerOnline,
        ...(ice.expiresAt !== undefined ? { expiresAt: ice.expiresAt } : {}),
        iceServers: ice.iceServers,
      });
      return;
    }

    if (frame.type === "peer_status") {
      ws.serializeAttachment(state);
      if (state.role === "client") {
        safeSend(ws, {
          type: "peer_status",
          role: "hub",
          online: this.host.getWebSockets("role:hub").length > 0,
          roomEpoch: Math.max(state.roomEpoch, minRoomEpoch),
        });
      } else {
        safeSend(ws, {
          type: "peer_status",
          role: "client",
          online: this.host.getWebSockets("role:client").length > 0,
        });
      }
      return;
    }

    if (frame.type === "trickle_candidate") {
      const current = state.attempts[frame.attemptId] ?? 0;
      if (current >= SIGNAL_MAX_CANDIDATES_PER_ATTEMPT) {
        ws.serializeAttachment(state);
        return;
      }
      const keys = Object.keys(state.attempts);
      if (!Object.hasOwn(state.attempts, frame.attemptId) && keys.length >= MAX_TRACKED_ATTEMPTS) {
        delete state.attempts[keys[0]!];
      }
      state.attempts[frame.attemptId] = current + 1;
      ws.serializeAttachment(state);
      this.#forwardPeerFrame(state, frame);
      return;
    }

    if (frame.type === "dial_request") {
      if (state.role !== "client") {
        ws.serializeAttachment(state);
        safeClose(ws, WS_CLOSE_INVALID_FRAME, "invalid_frame");
        return;
      }
      const dialExp = Math.min(state.exp, now + SIGNAL_ACTIVE_WINDOW_MS);
      state.dialExp = dialExp;
      state.dialAttemptId = frame.attemptId;
      ws.serializeAttachment(state);
      await this.#scheduleAlarmEarlier(dialExp);
      const hubs = this.host.getWebSockets("role:hub");
      if (hubs.length === 0) {
        safeSend(ws, {
          type: "peer_status",
          role: "hub",
          online: false,
          roomEpoch: Math.max(state.roomEpoch, minRoomEpoch),
        });
        return;
      }
      const outbound = { ...frame, fromDeviceId: state.deviceId };
      for (const hub of hubs) safeSend(hub, outbound);
      return;
    }

    if (frame.type === "dial_answer") {
      if (state.role !== "hub") {
        ws.serializeAttachment(state);
        safeClose(ws, WS_CLOSE_INVALID_FRAME, "invalid_frame");
        return;
      }
      ws.serializeAttachment(state);
      const targets = this.#resolveClientTargets(state.kind, frame.toDeviceId);
      for (const target of targets) {
        const targetState = readAttachment(target);
        if (targetState && targetState.dialAttemptId === frame.attemptId) {
          targetState.dialExp = undefined;
          targetState.dialAttemptId = undefined;
          target.serializeAttachment(targetState);
        }
        safeSend(target, frame);
      }
      return;
    }

    if (frame.type === "dial_cancel") {
      if (state.role === "client" && state.dialAttemptId === frame.attemptId) {
        state.dialExp = undefined;
        state.dialAttemptId = undefined;
      }
      ws.serializeAttachment(state);
      this.#forwardPeerFrame(state, frame);
    }
  }

  #resolveClientTargets(kind: "room" | "pairing", toDeviceId?: string): SignalWebSocket[] {
    if (toDeviceId) return this.host.getWebSockets(`device:${toDeviceId}`);
    if (kind === "pairing") return this.host.getWebSockets("role:client");
    return [];
  }

  #forwardPeerFrame(
    sender: SignalSocketAttachment,
    frame: { type: "trickle_candidate" | "dial_cancel"; attemptId: string; toDeviceId?: string; candidate?: string; reason?: string },
  ): void {
    if (sender.role === "client") {
      const outbound = { ...frame, fromDeviceId: sender.deviceId };
      for (const hub of this.host.getWebSockets("role:hub")) safeSend(hub, outbound);
      return;
    }
    const targets = this.#resolveClientTargets(sender.kind, frame.toDeviceId);
    for (const target of targets) safeSend(target, frame);
  }

  handleClose(ws: SignalWebSocket): void {
    const state = readAttachment(ws);
    if (!state) return;
    if (state.role === "hub") {
      const remainingHubs = this.host.getWebSockets("role:hub").filter(sock => sock !== ws);
      if (remainingHubs.length === 0) {
        for (const client of this.host.getWebSockets("role:client")) {
          safeSend(client, { type: "peer_status", role: "hub", online: false });
        }
      }
      return;
    }
    if (state.deviceId) {
      const remainingSame = this.host.getWebSockets(`device:${state.deviceId}`).filter(sock => sock !== ws);
      if (remainingSame.length === 0) {
        for (const hub of this.host.getWebSockets("role:hub")) {
          safeSend(hub, { type: "peer_status", role: "client", deviceId: state.deviceId, online: false });
        }
      }
    }
  }

  async handleAlarm(): Promise<void> {
    await this.host.blockConcurrencyWhile(async () => {
      const now = this.host.now();
      this.#alarmScheduledAt = undefined;
      const pairing = await this.host.storage.get<PersistedPairingSession>(PAIRING_SESSION_KEY);
      if (pairing && now >= pairing.expiresAt) {
        for (const ws of this.host.getWebSockets()) {
          safeClose(ws, WS_CLOSE_PAIRING_EXPIRED, "pairing_expired");
        }
        await this.host.storage.deleteAlarm();
        await this.host.storage.deleteAll();
        await this.host.onPairingClosed?.(pairing.ipHash, pairing.sessionId, now);
        return;
      }

      let nextAlarm = pairing ? pairing.expiresAt : Infinity;
      for (const ws of this.host.getWebSockets()) {
        const state = readAttachment(ws);
        if (!state) continue;
        if (now >= state.exp) {
          safeClose(ws, WS_CLOSE_TOKEN_EXPIRED, "token_expired");
          continue;
        }
        nextAlarm = Math.min(nextAlarm, state.exp);
        if (state.dialExp !== undefined) {
          if (now >= state.dialExp) {
            const attemptId = state.dialAttemptId;
            state.dialExp = undefined;
            state.dialAttemptId = undefined;
            ws.serializeAttachment(state);
            if (attemptId) safeSend(ws, { type: "dial_cancel", attemptId, reason: "signal_window_timeout" });
          } else {
            nextAlarm = Math.min(nextAlarm, state.dialExp);
          }
        }
      }

      const meta = await this.host.storage.get<PersistedRoomMeta>(ROOM_META_KEY);
      if (meta) {
        let dirty = false;
        const kept: Record<string, number> = {};
        for (const [key, exp] of Object.entries(meta.revokedGrants)) {
          if (exp > now) {
            kept[key] = exp;
            nextAlarm = Math.min(nextAlarm, exp);
          } else {
            dirty = true;
          }
        }
        if (dirty) {
          const updated: PersistedRoomMeta = { ...meta, revokedGrants: kept };
          await this.host.storage.put(ROOM_META_KEY, updated);
          this.#metaCache = updated;
        }
      }

      if (Number.isFinite(nextAlarm)) {
        await this.#scheduleAlarmEarlier(nextAlarm);
      } else {
        await this.host.storage.deleteAlarm();
      }
    });
  }
}
