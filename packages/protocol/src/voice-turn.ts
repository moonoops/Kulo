import { validatePublicHost } from "./devices.js";

export type VoiceTurnAuthMode = "hmac" | "static";

export interface VoiceIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** Public view in VoiceSnapshot.call.turn — never exposes plaintext secrets or credentials. */
export interface VoiceTurnSettings {
  urls: string[];
  authMode: VoiceTurnAuthMode;
  username?: string;
  hasSecret: boolean;
  hasCredential: boolean;
}

/** Write payload for VoiceSettingsInput.call.turn (or `null` to clear TURN configuration). */
export interface VoiceTurnSettingsInput {
  urls: string[];
  authMode: VoiceTurnAuthMode;
  sharedSecret?: string;
  clearSecret?: boolean;
  username?: string;
  credential?: string;
  clearCredential?: boolean;
}

export const VOICE_TURN_MAX_URLS = 8;
export const VOICE_TURN_URL_MAX_LENGTH = 512;

export function validateVoiceTurnUrl(raw: unknown): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "TURN 地址必须是字符串。" };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > VOICE_TURN_URL_MAX_LENGTH || /[\s\p{Cc}\p{Bidi_Control}]/u.test(trimmed)) {
    return { ok: false, error: "TURN 地址格式无效。" };
  }
  const match = /^(turns?):(.+)$/iu.exec(trimmed);
  if (!match) return { ok: false, error: "仅支持 turn: 或 turns: 协议的 TURN 服务器地址。" };
  const scheme = match[1]!.toLowerCase() as "turn" | "turns";
  const rest = match[2]!;
  if (rest.startsWith("//") || rest.includes("/") || rest.includes("\\") || rest.includes("#") || rest.includes("@")) {
    return { ok: false, error: "TURN 地址格式无效（不应包含路径、认证信息或 //）。" };
  }
  const qIdx = rest.indexOf("?");
  const authority = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
  const query = qIdx >= 0 ? rest.slice(qIdx + 1) : "";
  if (!authority) return { ok: false, error: "TURN 地址缺少主机名。" };

  let transport: "udp" | "tcp" | undefined;
  if (qIdx >= 0) {
    const qMatch = /^transport=(udp|tcp)$/iu.exec(query);
    if (!qMatch) return { ok: false, error: "TURN 查询参数仅支持 ?transport=udp 或 ?transport=tcp。" };
    transport = qMatch[1]!.toLowerCase() as "udp" | "tcp";
  }

  let hostPart: string;
  let portPart: string | undefined;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end <= 1) return { ok: false, error: "TURN IPv6 地址格式无效。" };
    hostPart = authority.slice(1, end);
    const tail = authority.slice(end + 1);
    if (tail) {
      if (!tail.startsWith(":")) return { ok: false, error: "TURN 端口格式无效。" };
      portPart = tail.slice(1);
    }
  } else {
    const colon = authority.indexOf(":");
    if (colon >= 0) {
      if (authority.indexOf(":", colon + 1) >= 0) return { ok: false, error: "TURN IPv6 地址请使用方括号包裹。" };
      hostPart = authority.slice(0, colon);
      portPart = authority.slice(colon + 1);
    } else {
      hostPart = authority;
    }
  }

  let port: number | undefined;
  if (portPart !== undefined) {
    if (!/^[1-9]\d{0,4}$/u.test(portPart)) return { ok: false, error: "TURN 端口号无效。" };
    const n = Number(portPart);
    if (n < 1 || n > 65535) return { ok: false, error: "TURN 端口号无效。" };
    port = n;
  }

  const hostRes = validatePublicHost(hostPart);
  if (!hostRes.ok) {
    return { ok: false, error: "TURN 服务器地址必须为公网 IP 或完整公网域名，禁止内网、回环或链路本地地址。" };
  }
  const formattedHost = hostRes.kind === "ipv6" ? `[${hostRes.host}]` : hostRes.host;
  const normalized = `${scheme}:${formattedHost}${port !== undefined ? `:${port}` : ""}${transport ? `?transport=${transport}` : ""}`;
  return { ok: true, url: normalized };
}

export function validateVoiceTurnUrls(
  raw: unknown,
  options: { allowEmpty?: boolean } = {},
): { ok: true; urls: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: "TURN 地址列表无效。" };
  if (raw.length > VOICE_TURN_MAX_URLS) {
    return { ok: false, error: `TURN 服务器地址数量不能超过 ${VOICE_TURN_MAX_URLS} 个。` };
  }
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const res = validateVoiceTurnUrl(item);
    if (!res.ok) return res;
    if (!seen.has(res.url)) {
      seen.add(res.url);
      urls.push(res.url);
    }
  }
  if (!urls.length && !options.allowEmpty) {
    return { ok: false, error: "请至少填写一个有效的 TURN 服务器地址。" };
  }
  return { ok: true, urls };
}
