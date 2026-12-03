// SPDX-License-Identifier: Apache-2.0
import { utf8Encode } from "./base64.js";
import type { SignalIceServer } from "./ice-config.js";

export const SIGNAL_MAX_FRAME_BYTES = 4096;
export const SIGNAL_MAX_MESSAGES_PER_MIN = 30;
export const SIGNAL_RATE_WINDOW_MS = 60_000;
export const SIGNAL_MAX_CANDIDATES_PER_ATTEMPT = 16;
export const SIGNAL_ACTIVE_WINDOW_MS = 30_000;

export interface DialRequestFrame {
  type: "dial_request";
  attemptId: string;
  ufrag: string;
  pwd: string;
  candidates?: string[];
  fromDeviceId?: string;
}

export interface DialAnswerFrame {
  type: "dial_answer";
  attemptId: string;
  toDeviceId?: string;
  ufrag: string;
  pwd: string;
  candidates?: string[];
}

export interface TrickleCandidateFrame {
  type: "trickle_candidate";
  attemptId: string;
  toDeviceId?: string;
  fromDeviceId?: string;
  candidate: string;
}

export interface DialCancelFrame {
  type: "dial_cancel";
  attemptId: string;
  toDeviceId?: string;
  fromDeviceId?: string;
  reason?: string;
}

export interface PeerStatusFrame {
  type: "peer_status";
  role?: "hub" | "client";
  deviceId?: string;
  online?: boolean;
  roomEpoch?: number;
}

export interface IceConfigFrame {
  type: "ice_config";
  roomEpoch?: number;
  peerOnline?: boolean;
  expiresAt?: number;
  iceServers?: SignalIceServer[];
}

export type SignalControlFrame =
  | DialRequestFrame
  | DialAnswerFrame
  | TrickleCandidateFrame
  | DialCancelFrame
  | PeerStatusFrame
  | IceConfigFrame;

export type FrameParseResult =
  | { ok: true; kind: "ping" }
  | { ok: true; kind: "frame"; frame: SignalControlFrame }
  | { ok: false; reason: "binary_not_allowed" | "message_too_big" | "invalid_frame" };

const ATTEMPT_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isCleanText(value: unknown, minLen: number, maxLen: number): value is string {
  return typeof value === "string" && value.length >= minLen && value.length <= maxLen && !CONTROL_CHAR_RE.test(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key !== "string" || !allowed.has(key)) return false;
  }
  return true;
}

function parseCandidatesList(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > SIGNAL_MAX_CANDIDATES_PER_ATTEMPT) return null;
  const out: string[] = [];
  for (const item of value) {
    if (!isCleanText(item, 1, 512)) return null;
    out.push(item);
  }
  return out;
}

const DIAL_REQUEST_KEYS = new Set(["type", "attemptId", "ufrag", "pwd", "candidates"]);
const DIAL_ANSWER_KEYS = new Set(["type", "attemptId", "toDeviceId", "ufrag", "pwd", "candidates"]);
const TRICKLE_KEYS = new Set(["type", "attemptId", "toDeviceId", "candidate"]);
const CANCEL_KEYS = new Set(["type", "attemptId", "toDeviceId", "reason"]);
const PEER_STATUS_KEYS = new Set(["type"]);
const ICE_CONFIG_KEYS = new Set(["type"]);

/**
 * First-line anti-relay physical hard lock:
 * 1. Reject binary ArrayBuffer frames immediately (1003).
 * 2. Handle exact plain-text "ping" heartbeat before JSON parsing.
 * 3. Reject UTF-8 frames > 4096 bytes before JSON.parse (1009).
 * 4. Allow strictly whitelisted signaling control frames with bounded fields.
 */
export function parseIncomingSignalMessage(raw: string | ArrayBuffer | ArrayBufferView): FrameParseResult {
  if (typeof raw !== "string") {
    return { ok: false, reason: "binary_not_allowed" };
  }
  if (raw === "ping") {
    return { ok: true, kind: "ping" };
  }
  if (utf8Encode(raw).byteLength > SIGNAL_MAX_FRAME_BYTES) {
    return { ok: false, reason: "message_too_big" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "invalid_frame" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_frame" };
  }
  const obj = parsed as Record<string, unknown>;
  switch (obj.type) {
    case "dial_request": {
      if (!hasOnlyKeys(obj, DIAL_REQUEST_KEYS)) return { ok: false, reason: "invalid_frame" };
      if (typeof obj.attemptId !== "string" || !ATTEMPT_ID_RE.test(obj.attemptId)) return { ok: false, reason: "invalid_frame" };
      if (!isCleanText(obj.ufrag, 1, 128) || !isCleanText(obj.pwd, 1, 256)) return { ok: false, reason: "invalid_frame" };
      const candidates = parseCandidatesList(obj.candidates);
      if (candidates === null) return { ok: false, reason: "invalid_frame" };
      return {
        ok: true,
        kind: "frame",
        frame: {
          type: "dial_request",
          attemptId: obj.attemptId,
          ufrag: obj.ufrag,
          pwd: obj.pwd,
          ...(candidates !== undefined ? { candidates } : {}),
        },
      };
    }
    case "dial_answer": {
      if (!hasOnlyKeys(obj, DIAL_ANSWER_KEYS)) return { ok: false, reason: "invalid_frame" };
      if (typeof obj.attemptId !== "string" || !ATTEMPT_ID_RE.test(obj.attemptId)) return { ok: false, reason: "invalid_frame" };
      if (obj.toDeviceId !== undefined && (typeof obj.toDeviceId !== "string" || !DEVICE_ID_RE.test(obj.toDeviceId))) {
        return { ok: false, reason: "invalid_frame" };
      }
      if (!isCleanText(obj.ufrag, 1, 128) || !isCleanText(obj.pwd, 1, 256)) return { ok: false, reason: "invalid_frame" };
      const candidates = parseCandidatesList(obj.candidates);
      if (candidates === null) return { ok: false, reason: "invalid_frame" };
      return {
        ok: true,
        kind: "frame",
        frame: {
          type: "dial_answer",
          attemptId: obj.attemptId,
          ufrag: obj.ufrag,
          pwd: obj.pwd,
          ...(obj.toDeviceId !== undefined ? { toDeviceId: obj.toDeviceId } : {}),
          ...(candidates !== undefined ? { candidates } : {}),
        },
      };
    }
    case "trickle_candidate": {
      if (!hasOnlyKeys(obj, TRICKLE_KEYS)) return { ok: false, reason: "invalid_frame" };
      if (typeof obj.attemptId !== "string" || !ATTEMPT_ID_RE.test(obj.attemptId)) return { ok: false, reason: "invalid_frame" };
      if (obj.toDeviceId !== undefined && (typeof obj.toDeviceId !== "string" || !DEVICE_ID_RE.test(obj.toDeviceId))) {
        return { ok: false, reason: "invalid_frame" };
      }
      if (!isCleanText(obj.candidate, 1, 512)) return { ok: false, reason: "invalid_frame" };
      return {
        ok: true,
        kind: "frame",
        frame: {
          type: "trickle_candidate",
          attemptId: obj.attemptId,
          candidate: obj.candidate,
          ...(obj.toDeviceId !== undefined ? { toDeviceId: obj.toDeviceId } : {}),
        },
      };
    }
    case "dial_cancel": {
      if (!hasOnlyKeys(obj, CANCEL_KEYS)) return { ok: false, reason: "invalid_frame" };
      if (typeof obj.attemptId !== "string" || !ATTEMPT_ID_RE.test(obj.attemptId)) return { ok: false, reason: "invalid_frame" };
      if (obj.toDeviceId !== undefined && (typeof obj.toDeviceId !== "string" || !DEVICE_ID_RE.test(obj.toDeviceId))) {
        return { ok: false, reason: "invalid_frame" };
      }
      if (obj.reason !== undefined && !isCleanText(obj.reason, 1, 64)) return { ok: false, reason: "invalid_frame" };
      return {
        ok: true,
        kind: "frame",
        frame: {
          type: "dial_cancel",
          attemptId: obj.attemptId,
          ...(obj.toDeviceId !== undefined ? { toDeviceId: obj.toDeviceId } : {}),
          ...(obj.reason !== undefined ? { reason: obj.reason } : {}),
        },
      };
    }
    case "peer_status": {
      if (!hasOnlyKeys(obj, PEER_STATUS_KEYS)) return { ok: false, reason: "invalid_frame" };
      return { ok: true, kind: "frame", frame: { type: "peer_status" } };
    }
    case "ice_config": {
      if (!hasOnlyKeys(obj, ICE_CONFIG_KEYS)) return { ok: false, reason: "invalid_frame" };
      return { ok: true, kind: "frame", frame: { type: "ice_config" } };
    }
    default:
      return { ok: false, reason: "invalid_frame" };
  }
}
