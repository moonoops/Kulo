// SPDX-License-Identifier: Apache-2.0

export interface SignalIceServer {
  urls: string[];
  username?: string;
  credential?: string;
  expiresAt?: number;
}

export interface SignalIceConfig {
  iceServers: SignalIceServer[];
  expiresAt?: number;
}

export const DEFAULT_CLOUDFLARE_STUN_URLS = [
  "stun:stun.cloudflare.com:3478",
  "stun:stun.cloudflare.com:53",
] as const;

export const DEFAULT_ICE_SERVERS: readonly SignalIceServer[] = Object.freeze([
  Object.freeze({ urls: [...DEFAULT_CLOUDFLARE_STUN_URLS] }),
]);

const ICE_URL_PATTERN = /^(?:stuns?|turns?):[A-Za-z0-9._:[\]-]+(?:\?transport=(?:udp|tcp))?$/i;

function isValidIceUrl(value: unknown): value is string {
  return typeof value === "string" && value.length >= 6 && value.length <= 256 && ICE_URL_PATTERN.test(value);
}

function isCleanCredentialText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
}

function normalizeIceServer(entry: unknown): SignalIceServer {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new TypeError("invalid_ice_servers_config");
  }
  const obj = entry as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "urls" && key !== "username" && key !== "credential" && key !== "expiresAt") {
      throw new TypeError("invalid_ice_servers_config");
    }
  }
  const rawUrls = typeof obj.urls === "string" ? [obj.urls] : obj.urls;
  if (!Array.isArray(rawUrls) || rawUrls.length === 0 || rawUrls.length > 8 || !rawUrls.every(isValidIceUrl)) {
    throw new TypeError("invalid_ice_servers_config");
  }
  const server: SignalIceServer = { urls: [...rawUrls] };
  if (obj.username !== undefined) {
    if (!isCleanCredentialText(obj.username)) throw new TypeError("invalid_ice_servers_config");
    server.username = obj.username;
  }
  if (obj.credential !== undefined) {
    if (!isCleanCredentialText(obj.credential)) throw new TypeError("invalid_ice_servers_config");
    server.credential = obj.credential;
  }
  if (obj.expiresAt !== undefined) {
    if (typeof obj.expiresAt !== "number" || !Number.isSafeInteger(obj.expiresAt) || obj.expiresAt < 0) {
      throw new TypeError("invalid_ice_servers_config");
    }
    server.expiresAt = obj.expiresAt;
  }
  return server;
}

/** Parse and validate SIGNAL_ICE_SERVERS_JSON, falling back to Cloudflare public STUN when omitted. */
export function parseIceServersJson(raw?: string): SignalIceServer[] {
  if (!raw || !raw.trim()) {
    return DEFAULT_ICE_SERVERS.map(server => ({ urls: [...server.urls] }));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TypeError("invalid_ice_servers_config");
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 16) {
    throw new TypeError("invalid_ice_servers_config");
  }
  return parsed.map(normalizeIceServer);
}

/** Build a dynamic standard RTCIceServer superset payload, pruning any expired TURN entries. */
export function resolveIceConfig(servers: readonly SignalIceServer[], now: number): SignalIceConfig {
  const active: SignalIceServer[] = [];
  let minExpiry: number | undefined;
  for (const server of servers) {
    if (server.expiresAt !== undefined && server.expiresAt <= now) continue;
    const copy: SignalIceServer = { urls: [...server.urls] };
    if (server.username !== undefined) copy.username = server.username;
    if (server.credential !== undefined) copy.credential = server.credential;
    if (server.expiresAt !== undefined) {
      copy.expiresAt = server.expiresAt;
      minExpiry = minExpiry === undefined ? server.expiresAt : Math.min(minExpiry, server.expiresAt);
    }
    active.push(copy);
  }
  if (active.length === 0) {
    return { iceServers: DEFAULT_ICE_SERVERS.map(server => ({ urls: [...server.urls] })) };
  }
  return minExpiry === undefined ? { iceServers: active } : { iceServers: active, expiresAt: minExpiry };
}
