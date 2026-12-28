// SPDX-License-Identifier: Apache-2.0
import * as E from "@kulo/edge-core";
import * as S from "./schema.js";

export const DEFAULT_CLOUDFLARE_TURN_ENDPOINT_BASE = "https://rtc.live.cloudflare.com";
export const DEFAULT_CLOUDFLARE_GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";

export interface TurnCredentialsProvider {
  generate(input: { deviceHash: string; ttlSeconds: number; now: number }): Promise<S.SignalIceServer[]>;
}

export interface CloudflareTurnProviderOptions {
  keyId: string;
  apiToken: string;
  endpointBase?: string;
  fetchFn?: typeof fetch;
}

/**
 * Mints short-lived Cloudflare Realtime TURN ICE server credentials on demand.
 * Reuses the `Set-Cookie` token in isolate memory when returned by Cloudflare
 * so regional/sticky key routing avoids extra round-trips.
 */
export function createCloudflareTurnProvider(opts: CloudflareTurnProviderOptions): TurnCredentialsProvider {
  const keyId = opts.keyId.trim();
  const apiToken = opts.apiToken.trim();
  const base = (opts.endpointBase?.trim() || DEFAULT_CLOUDFLARE_TURN_ENDPOINT_BASE).replace(/\/+$/, "");
  const fetchFn = opts.fetchFn ?? fetch;
  let stickyCookie: string | undefined;

  return {
    async generate({ deviceHash, ttlSeconds, now }) {
      const clampedTtl = Math.max(S.MIN_TURN_TTL_SECONDS, Math.min(S.MAX_TURN_TTL_SECONDS, Math.trunc(ttlSeconds)));
      const headers: Record<string, string> = {
        authorization: `Bearer ${apiToken}`,
        "content-type": "application/json",
      };
      if (stickyCookie) headers.cookie = stickyCookie;
      const url = `${base}/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
      let res: Response;
      try {
        res = await fetchFn(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ ttl: clampedTtl, customIdentifier: `d:${deviceHash.slice(0, 16)}` }),
        });
      } catch {
        throw new S.SignalError(503, "turn_unavailable");
      }
      const setCookie = res.headers.get("set-cookie");
      if (setCookie) {
        const pair = setCookie.split(";")[0]?.trim();
        if (pair && pair.includes("=") && pair.length <= 512) stickyCookie = pair;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new S.SignalError(503, "turn_unavailable");
      }
      let body: unknown;
      try {
        body = JSON.parse(new TextDecoder().decode(await E.readBoundedBody(res, 16_384)));
      } catch {
        throw new S.SignalError(503, "turn_unavailable");
      }
      if (!E.isRecord(body)) throw new S.SignalError(503, "turn_unavailable");
      const raw = body.iceServers;
      const list = Array.isArray(raw) ? raw : E.isRecord(raw) ? [raw] : [];
      const expiresAt = now + clampedTtl * 1000;
      const normalized = S.normalizeTurnIceServers(list, expiresAt);
      if (!normalized.length) throw new S.SignalError(503, "turn_unavailable");
      return normalized;
    },
  };
}

export function utcMonthKey(now: number): string {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function utcMonthStartIso(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0)).toISOString();
}

export interface TurnBudgetThresholds {
  degradeGb?: number;
  hardStopGb?: number;
  overrideMode?: S.TurnGuardMode;
}

export function evaluateTurnGuardMode(usedGb: number, thresholds: Omit<TurnBudgetThresholds, "overrideMode"> = {}): S.TurnGuardMode {
  const degradeGb = thresholds.degradeGb ?? S.TURN_DEGRADE_DEFAULT_GB;
  const hardStopGb = thresholds.hardStopGb ?? S.TURN_HARD_STOP_DEFAULT_GB;
  if (!Number.isFinite(usedGb) || usedGb < 0) return "normal";
  if (usedGb >= hardStopGb) return "off";
  if (usedGb >= degradeGb) return "text_only";
  return "normal";
}

export function resolveEffectiveTurnGuardState(
  stored: S.TurnGuardState | undefined,
  now: number,
  thresholds: TurnBudgetThresholds = {},
): S.TurnGuardState {
  const month = utcMonthKey(now);
  if (thresholds.overrideMode) {
    return { mode: thresholds.overrideMode, usedGb: stored?.month === month ? stored.usedGb : 0, month, updatedAt: now };
  }
  if (!stored || stored.month !== month) {
    return { mode: "normal", usedGb: 0, month, updatedAt: now };
  }
  return {
    mode: evaluateTurnGuardMode(stored.usedGb, thresholds),
    usedGb: stored.usedGb,
    month,
    updatedAt: stored.updatedAt,
  };
}

export function isValidTurnGuardState(value: unknown): value is S.TurnGuardState {
  return E.isRecord(value)
    && (value.mode === "normal" || value.mode === "text_only" || value.mode === "off")
    && typeof value.usedGb === "number" && Number.isFinite(value.usedGb) && value.usedGb >= 0
    && typeof value.month === "string" && /^\d{4}-\d{2}$/.test(value.month)
    && typeof value.updatedAt === "number" && Number.isSafeInteger(value.updatedAt) && value.updatedAt >= 0;
}

const TURN_USAGE_GRAPHQL_QUERY = `query TurnMonthlyUsage($accountTag: String!, $start: Time!, $end: Time!, $keyId: String) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      callsTurnUsageAdaptiveGroups(limit: 1000, filter: { datetime_geq: $start, datetime_leq: $end, keyId: $keyId }) {
        sum {
          egressBytes
        }
      }
    }
  }
}`;

export interface FetchTurnMonthlyUsageOptions {
  accountId: string;
  apiToken: string;
  turnKeyId?: string;
  now?: number;
  graphqlEndpoint?: string;
  fetchFn?: typeof fetch;
}

/**
 * Queries Cloudflare GraphQL Analytics for current UTC month TURN egress bytes.
 * Returns decimal GB (`bytes / 1e9`), matching Cloudflare Realtime TURN billing.
 */
export async function fetchCloudflareTurnMonthlyGb(opts: FetchTurnMonthlyUsageOptions): Promise<number> {
  const now = opts.now ?? Date.now();
  const fetchFn = opts.fetchFn ?? fetch;
  const endpoint = opts.graphqlEndpoint?.trim() || DEFAULT_CLOUDFLARE_GRAPHQL_ENDPOINT;
  const res = await fetchFn(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${opts.apiToken.trim()}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: TURN_USAGE_GRAPHQL_QUERY,
      variables: {
        accountTag: opts.accountId.trim(),
        start: utcMonthStartIso(now),
        end: new Date(now).toISOString(),
        ...(opts.turnKeyId?.trim() ? { keyId: opts.turnKeyId.trim() } : {}),
      },
    }),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`turn_analytics_http_${res.status}`);
  }
  const json: unknown = JSON.parse(new TextDecoder().decode(await E.readBoundedBody(res, 65_536)));
  if (!E.isRecord(json) || (Array.isArray(json.errors) && json.errors.length > 0)) {
    throw new Error("turn_analytics_graphql_error");
  }
  const data = E.isRecord(json.data) ? json.data : undefined;
  const viewer = data && E.isRecord(data.viewer) ? data.viewer : undefined;
  const accounts = viewer && Array.isArray(viewer.accounts) ? viewer.accounts : [];
  let totalBytes = 0;
  for (const acc of accounts) {
    if (!E.isRecord(acc) || !Array.isArray(acc.callsTurnUsageAdaptiveGroups)) continue;
    for (const group of acc.callsTurnUsageAdaptiveGroups) {
      if (!E.isRecord(group) || !E.isRecord(group.sum)) continue;
      const bytes = group.sum.egressBytes;
      if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0) totalBytes += bytes;
    }
  }
  return Math.round((totalBytes / 1e9) * 1000) / 1000;
}
