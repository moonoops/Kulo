import { createHmac, randomBytes } from "node:crypto";
import {
  validateVoiceTurnUrl, validateVoiceTurnUrls,
  type VoiceIceServer, type VoiceTurnAuthMode, type VoiceTurnSettingsInput,
} from "@kulo/protocol";
import { isRecord } from "./core/validation.js";

export { validateVoiceTurnUrl, validateVoiceTurnUrls };

export const VOICE_TURN_TTL_SECONDS = 600;
const MAX_SECRET_LEN = 2048;
const MAX_USERNAME_LEN = 256;
const ALLOWED_TURN_FIELDS = new Set([
  "urls", "authMode", "sharedSecret", "clearSecret", "username", "credential", "clearCredential",
]);

export interface ParsedVoiceTurnInput {
  clear?: true;
  urls: string[];
  authMode: VoiceTurnAuthMode;
  sharedSecret?: string;
  clearSecret?: boolean;
  username?: string;
  credential?: string;
  clearCredential?: boolean;
}

export interface ResolvedVoiceTurnConfig {
  urls: string[];
  authMode: VoiceTurnAuthMode;
  sharedSecret?: string;
  username?: string;
  credential?: string;
}

function cleanSecret(value: unknown, label: string): { ok: true; value?: string } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== "string" || value.length > MAX_SECRET_LEN || /[\x00-\x1f\x7f]/.test(value)) {
    return { ok: false, error: `${label}格式无效。` };
  }
  const trimmed = value.trim();
  return { ok: true, value: trimmed || undefined };
}

function cleanUsername(value: unknown): { ok: true; value?: string } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== "string" || value.length > MAX_USERNAME_LEN || /[\x00-\x1f\x7f:]/.test(value)) {
    return { ok: false, error: "TURN 用户名格式无效。" };
  }
  const trimmed = value.trim();
  return { ok: true, value: trimmed || undefined };
}

export function validateVoiceTurnSettingsInput(
  raw: unknown,
): { ok: true; value: ParsedVoiceTurnInput } | { ok: false; error: string } {
  if (raw === null) {
    return { ok: true, value: { clear: true, urls: [], authMode: "hmac" } };
  }
  if (!isRecord(raw) || Object.keys(raw).some((k) => !ALLOWED_TURN_FIELDS.has(k))) {
    return { ok: false, error: "TURN 配置包含不支持的字段。" };
  }
  const authMode = raw.authMode;
  if (authMode !== "hmac" && authMode !== "static") {
    return { ok: false, error: "TURN 认证模式仅支持 hmac 或 static。" };
  }
  const clearSecret = raw.clearSecret;
  if (clearSecret !== undefined && typeof clearSecret !== "boolean") {
    return { ok: false, error: "TURN 清除密钥标记必须是布尔值。" };
  }
  const clearCredential = raw.clearCredential;
  if (clearCredential !== undefined && typeof clearCredential !== "boolean") {
    return { ok: false, error: "TURN 清除凭据标记必须是布尔值。" };
  }
  const urlsRes = validateVoiceTurnUrls(raw.urls, { allowEmpty: true });
  if (!urlsRes.ok) return urlsRes;
  if (urlsRes.urls.length === 0) {
    return { ok: true, value: { clear: true, urls: [], authMode } };
  }
  const secretRes = cleanSecret(raw.sharedSecret, "TURN 共享密钥");
  if (!secretRes.ok) return secretRes;
  const credRes = cleanSecret(raw.credential, "TURN 密码");
  if (!credRes.ok) return credRes;
  const userRes = cleanUsername(raw.username);
  if (!userRes.ok) return userRes;

  return {
    ok: true,
    value: {
      urls: urlsRes.urls,
      authMode,
      ...(secretRes.value !== undefined ? { sharedSecret: secretRes.value } : {}),
      ...(clearSecret ? { clearSecret: true } : {}),
      ...(userRes.value !== undefined ? { username: userRes.value } : {}),
      ...(credRes.value !== undefined ? { credential: credRes.value } : {}),
      ...(clearCredential ? { clearCredential: true } : {}),
    },
  };
}

/** Mint RFC 5389/5766 ephemeral HMAC-SHA1 or static TURN ICE servers. */
export function mintVoiceTurnIceServers(
  config: ResolvedVoiceTurnConfig,
  options: { nowMs?: number; ttlSeconds?: number; nonce?: string } = {},
): VoiceIceServer[] | undefined {
  const valid = validateVoiceTurnUrls(config.urls);
  if (!valid.ok) return undefined;

  if (config.authMode === "hmac") {
    const secret = config.sharedSecret?.trim();
    if (!secret) return undefined;
    const nowMs = options.nowMs ?? Date.now();
    const ttl = options.ttlSeconds ?? VOICE_TURN_TTL_SECONDS;
    const expiry = Math.floor(nowMs / 1000) + ttl;
    const nonce = options.nonce ?? randomBytes(12).toString("base64url");
    const username = `${expiry}:${nonce}`;
    const credential = createHmac("sha1", secret).update(username).digest("base64");
    return [{ urls: valid.urls, username, credential }];
  }

  const username = config.username?.trim();
  const credential = config.credential?.trim();
  if (!username || !credential) return undefined;
  return [{ urls: valid.urls, username, credential }];
}

export type { VoiceTurnSettingsInput };
