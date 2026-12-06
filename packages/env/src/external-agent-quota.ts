import {
  EXTERNAL_AGENT_KINDS, redactSensitiveText,
  type ExternalAgentKind, type ExternalAgentQuotaCredits, type ExternalAgentQuotaProbeResult,
  type ExternalAgentQuotaSeverity, type ExternalAgentQuotaWindow,
} from "@kulo/protocol";
import { isObj, V } from "./external-agent-rpc.js";

const BALANCE_RE = /^[$€£¥₩A-Z0-9.,/\s-]{1,48}$/;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const LOCAL_PATH_RE = /(?:\/Users\/|\/home\/|\/private\/var\/|[A-Za-z]:\\Users\\)[^\s"'`:;,)\]]+/gi;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

const mkMap = (spec: string) => Object.fromEntries(spec.split("|").map((p) => p.split(":")));
const PLAN_LABELS: Readonly<Partial<Record<ExternalAgentKind, Readonly<Record<string, string>>>>> = {
  codex: mkMap(
    "free:Free|go:Go|plus:Plus|pro:Pro|prolite:Pro Lite|promax:Pro Max|team:Team|" +
    "business:Business|self_serve_business_prolite:Business|self_serve_business_usage_based:Business|" +
    "enterprise:Enterprise|ent26:Enterprise|enterprise_cbp_automation:Enterprise|enterprise_cbp_usage_based:Enterprise|" +
    "edu:Edu|edu_plus:Edu Plus|edu_pro:Edu Pro|sci:Science|sci_plus:Science Plus",
  ),
  "claude-code": mkMap("pro:Pro|max:Max|team:Team|enterprise:Enterprise"),
  grok: mkMap("free:Free|basic:Basic|pro:Pro|supergrok:SuperGrok|super_grok:SuperGrok|supergrok_heavy:Heavy|heavy:Heavy|team:Team|business:Business|enterprise:Enterprise"),
};

const CLAUDE_BUCKETS: Readonly<Record<string, [string, number?, boolean?]>> = {
  five_hour: ["5h", 300, true], seven_day: ["7d", 10080, true], seven_day_sonnet: ["Sonnet 7d", 10080, true],
  seven_day_opus: ["Opus 7d", 10080, true], seven_day_oauth_apps: ["OAuth Apps 7d", 10080, true],
  seven_day_overage_included: ["7d", 10080], overage: ["Extra"],
};

const fin = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const pos = (v: unknown): v is number => fin(v) && v > 0;
const pick = (a: Record<string, unknown>, b: Record<string, unknown>, keys: readonly string[]) => {
  for (const k of keys) { if (a[k] !== undefined) return a[k]; if (b[k] !== undefined) return b[k]; }
};

export const quotaStatus = (
  kind: ExternalAgentKind, status: ExternalAgentQuotaProbeResult["status"], error?: string, fetchedAt = Date.now(),
): ExternalAgentQuotaProbeResult => ({ kind, status, source: "live", fetchedAt, windows: [], ...(error ? { error } : {}) });

const okQuota = (
  kind: ExternalAgentKind, source: "live" | "passive_run", fetchedAt: number, windows: ExternalAgentQuotaWindow[],
  extra?: { planLabel?: string; ordinaryUsageAllowed?: boolean; credits?: ExternalAgentQuotaCredits },
): ExternalAgentQuotaProbeResult => ({
  kind, status: "ok", source, fetchedAt, windows,
  ...(extra?.planLabel ? { planLabel: extra.planLabel } : {}),
  ...(extra?.ordinaryUsageAllowed !== undefined ? { ordinaryUsageAllowed: extra.ordinaryUsageAllowed } : {}),
  ...(extra?.credits ? { credits: extra.credits } : {}),
});

export const clampQuotaPercent = (v: number): number =>
  (Number.isFinite(v) ? Math.min(100, Math.max(0, Math.round(v))) : 0);

export function normalizeQuotaTimestampMs(v: unknown): number | undefined {
  const n = pos(v) ? v : typeof v === "string" && /^\d+(?:\.\d+)?$/.test(v.trim()) ? Number(v.trim()) : undefined;
  if (pos(n)) return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
  if (typeof v === "string" && v.trim()) { const p = Date.parse(v.trim()); return pos(p) ? p : undefined; }
}

export function normalizeQuotaPlanLabel(kind: ExternalAgentKind, raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const k = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return k && k !== "unknown" && k !== "none" ? PLAN_LABELS[kind]?.[k] : undefined;
}

export function sanitizeQuotaError(raw: unknown, extraRedact?: (v: string) => string): string | undefined {
  if (typeof raw !== "string") return undefined;
  let t = redactSensitiveText(raw);
  if (extraRedact) t = redactSensitiveText(extraRedact(t));
  t = t.replace(EMAIL_RE, "[email]").replace(LOCAL_PATH_RE, "[path]").replace(UUID_RE, "[id]")
    .replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, 200) : undefined;
}

export function sanitizeQuotaBalanceText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.replace(/\s+/g, " ").trim();
  return t && BALANCE_RE.test(t) ? t : undefined;
}

export function formatQuotaCurrencyAmount(minorUnits: number, currency?: string | null): string | undefined {
  if (!Number.isFinite(minorUnits)) return undefined;
  const code = typeof currency === "string" && /^[A-Za-z]{3}$/.test(currency.trim()) ? currency.trim().toUpperCase() : "USD";
  try {
    const fmt = new Intl.NumberFormat("en-US", { style: "currency", currency: code });
    const d = fmt.resolvedOptions().maximumFractionDigits ?? 2, major = minorUnits / 10 ** d;
    return sanitizeQuotaBalanceText(fmt.format(major).replace(/\u00a0/g, " ")) ?? sanitizeQuotaBalanceText(`${code} ${major.toFixed(d)}`);
  } catch { return sanitizeQuotaBalanceText(`$${(minorUnits / 100).toFixed(2)}`); }
}

const usedOverLimit = (used: unknown, lim: unknown, cur: string) => {
  const u = fin(used) ? formatQuotaCurrencyAmount(used, cur) : undefined;
  const l = pos(lim) ? formatQuotaCurrencyAmount(lim, cur) : undefined;
  return u && l ? sanitizeQuotaBalanceText(`${u} / ${l}`) : u;
};

const durLabel = (m: number | undefined, fb: string) =>
  !pos(m) ? fb : m < 60 ? `${Math.round(m)}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;

const severityOf = (pct: number, exh = false, warn = false): ExternalAgentQuotaSeverity =>
  exh || pct >= 95 ? "exhausted" : warn || pct >= 80 ? "warning" : "normal";

function sanitizeBucketLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const c = raw.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!c || /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/.test(c)) return undefined;
  return /^[A-Za-z0-9][A-Za-z0-9._/\s-]{0,39}$/.test(c) ? c : undefined;
}

function pushWin(
  out: ExternalAgentQuotaWindow[],
  e: { id: string; label: string; pct: unknown; reset?: unknown; mins?: number; bucket?: string; exh?: boolean; warn?: boolean; dedupe?: boolean },
): void {
  if (out.length >= 16 || !fin(e.pct)) return;
  const id = e.id.slice(0, 80);
  if (e.dedupe && out.some((w) => w.id === id)) return;
  const usedPercent = clampQuotaPercent(e.pct), resetsAt = normalizeQuotaTimestampMs(e.reset);
  out.push({
    id, label: e.label.slice(0, 80), usedPercent, severity: severityOf(usedPercent, e.exh, e.warn),
    ...(e.mins !== undefined ? { windowMinutes: e.mins } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(e.bucket ? { bucketLabel: e.bucket } : {}),
  });
}

const { clean: C, bool: B, optBool: OB, fin: F, oneOf: E, opt: O, list: L, shape: H } = V;
const validProbeShape = H({
  kind: (v) => EXTERNAL_AGENT_KINDS.includes(v as ExternalAgentKind),
  status: E(["ok", "api_key_billing", "unauthenticated", "unsupported", "unavailable"]),
  source: E(["live", "passive_run"]), fetchedAt: F(0, Infinity, true),
  planLabel: O(C(48)), ordinaryUsageAllowed: OB, error: O(C(400)),
  windows: L(16, H({
    id: C(80), label: C(80), usedPercent: F(0, 100), windowMinutes: O(F(0, Infinity, true)),
    resetsAt: O(F(0, Infinity, true)), severity: O(E(["normal", "warning", "exhausted"])), bucketLabel: O(C(80)),
  }, true)),
  credits: O(H({
    hasCredits: B, unlimited: OB, isExtraUsage: OB,
    balanceText: O((x) => C(48)(x) && BALANCE_RE.test(x as string)), usedPercent: O(F(0, 100)),
  }, true)),
}, true);

export const isValidQuotaProbeResult = (v: unknown): v is ExternalAgentQuotaProbeResult => validProbeShape(v);

export function mergeQuotaProbeResults(
  prev: ExternalAgentQuotaProbeResult | undefined, inc: ExternalAgentQuotaProbeResult,
): ExternalAgentQuotaProbeResult {
  if (!prev || prev.kind !== inc.kind || prev.status !== "ok" || inc.status !== "ok") return inc;
  const windows = prev.windows.map((w) => ({ ...w })), byId = new Map(windows.map((w, i) => [w.id, i]));
  for (const w of inc.windows) {
    const idx = byId.get(w.id);
    if (idx !== undefined) windows[idx] = { ...windows[idx], ...w };
    else if (windows.length < 16) { byId.set(w.id, windows.length); windows.push({ ...w }); }
  }
  return okQuota(inc.kind, inc.source, inc.fetchedAt, windows, {
    planLabel: inc.planLabel ?? prev.planLabel,
    ordinaryUsageAllowed: inc.ordinaryUsageAllowed ?? prev.ordinaryUsageAllowed,
    credits: inc.credits ?? prev.credits,
  });
}

function parseCodexCredits(raw: unknown): ExternalAgentQuotaCredits | undefined {
  if (!isObj(raw)) return undefined;
  const hasCredits = Boolean(raw.hasCredits), unlimited = typeof raw.unlimited === "boolean" ? raw.unlimited : undefined;
  let balanceText: string | undefined;
  if (typeof raw.balance === "string" || typeof raw.balance === "number") {
    const s = String(raw.balance).trim();
    balanceText = /^-?\d+(?:\.\d+)?$/.test(s) && Number.isFinite(Number(s))
      ? sanitizeQuotaBalanceText(`$${Number(s).toFixed(2)}`) : sanitizeQuotaBalanceText(s);
  }
  return hasCredits || unlimited || balanceText
    ? { hasCredits, ...(unlimited !== undefined ? { unlimited } : {}), ...(balanceText ? { balanceText } : {}) } : undefined;
}

export function parseCodexRateLimitsSnapshot(
  payload: unknown, opts: { source: "live" | "passive_run"; fetchedAt?: number; accountPlanType?: unknown },
): ExternalAgentQuotaProbeResult | undefined {
  if (!isObj(payload)) return undefined;
  const ordinary = typeof payload.ordinaryUsageAllowed === "boolean" ? payload.ordinaryUsageAllowed : undefined;
  const buckets: Array<[string, Record<string, unknown>]> = isObj(payload.rateLimitsByLimitId)
    ? Object.entries(payload.rateLimitsByLimitId).filter((e): e is [string, Record<string, unknown>] => isObj(e[1]))
      .sort(([a], [b]) => (a === "codex" ? -1 : b === "codex" ? 1 : a.localeCompare(b)))
    : [];
  if (!buckets.length) {
    const s = isObj(payload.rateLimits) ? payload.rateLimits : payload;
    buckets.push([typeof s.limitId === "string" && s.limitId.trim() ? s.limitId.trim() : "codex", s]);
  }
  let planLabel = normalizeQuotaPlanLabel("codex", opts.accountPlanType), credits: ExternalAgentQuotaCredits | undefined;
  const windows: ExternalAgentQuotaWindow[] = [];
  for (const [key, snap] of buckets) {
    planLabel ??= normalizeQuotaPlanLabel("codex", snap.planType);
    credits ??= parseCodexCredits(snap.credits);
    const exh = ordinary === false || snap.spendControlReached === true || snap.rateLimitReachedType != null;
    const bucket = buckets.length > 1 && key !== "codex" ? sanitizeBucketLabel(snap.limitName ?? snap.normalModelSlug ?? key) : undefined;
    for (const slot of ["primary", "secondary"] as const) {
      const rw = snap[slot];
      if (!isObj(rw)) continue;
      const mins = pos(rw.windowDurationMins) ? Math.round(rw.windowDurationMins) : undefined;
      const dur = durLabel(mins, slot === "primary" ? "5h" : "7d");
      pushWin(windows, { id: `${key}:${slot}`, label: bucket ? `${bucket} ${dur}` : dur, pct: rw.usedPercent, reset: rw.resetsAt, mins, bucket, exh });
    }
  }
  if (!windows.length && !credits && !planLabel && ordinary === undefined) return undefined;
  return okQuota("codex", opts.source, opts.fetchedAt ?? Date.now(), windows, { planLabel, ordinaryUsageAllowed: ordinary, credits });
}

export function parseClaudeControlUsageResponse(response: unknown, fetchedAt = Date.now()): ExternalAgentQuotaProbeResult {
  if (!isObj(response)) return quotaStatus("claude-code", "unavailable", "Unexpected Claude usage payload", fetchedAt);
  const planLabel = normalizeQuotaPlanLabel("claude-code", response.subscription_type);
  const limits = isObj(response.rate_limits) ? response.rate_limits : null;
  if (response.rate_limits_available !== true || !limits) {
    const isApi = response.subscription_type == null;
    return { ...quotaStatus("claude-code", isApi ? "api_key_billing" : "unavailable", isApi ? undefined : "Rate limits unavailable", fetchedAt), ...(planLabel ? { planLabel } : {}) };
  }
  const windows: ExternalAgentQuotaWindow[] = [];
  for (const [key, [label, mins, ctrl]] of Object.entries(CLAUDE_BUCKETS)) {
    const e = ctrl ? limits[key] : undefined;
    if (isObj(e)) pushWin(windows, { id: key, label, pct: e.utilization, reset: e.resets_at, mins });
  }
  for (const raw of Array.isArray(limits.model_scoped) ? limits.model_scoped : []) {
    const model = isObj(raw) ? sanitizeBucketLabel(raw.display_name) : undefined;
    if (model) {
      const r = raw as Record<string, unknown>;
      pushWin(windows, { id: `model:${model.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`, label: `${model} 7d`, pct: r.utilization, reset: r.resets_at, mins: 10080, bucket: model, dedupe: true });
    }
  }
  let credits: ExternalAgentQuotaCredits | undefined;
  if (isObj(limits.extra_usage) && limits.extra_usage.is_enabled === true) {
    const ex = limits.extra_usage;
    const balanceText = usedOverLimit(ex.used_credits, ex.monthly_limit, typeof ex.currency === "string" ? ex.currency : "USD");
    credits = { hasCredits: true, isExtraUsage: true, ...(balanceText ? { balanceText } : {}), ...(fin(ex.utilization) ? { usedPercent: clampQuotaPercent(ex.utilization) } : {}) };
  }
  return okQuota("claude-code", "live", fetchedAt, windows, { planLabel, credits });
}

/** Passive SDKRateLimitInfo parser (utilization is a 0-1+ ratio, resetsAt is Unix seconds). */
export function parseClaudeRateLimitEvent(info: unknown, fetchedAt = Date.now()): ExternalAgentQuotaProbeResult | undefined {
  if (!isObj(info)) return undefined;
  const windows: ExternalAgentQuotaWindow[] = [];
  const add = (rawType: unknown, util: unknown, reset: unknown, status: unknown) => {
    const id = typeof rawType === "string" ? rawType.trim().slice(0, 80) : "";
    const meta = id && id !== "seven_day_oauth_apps" ? CLAUDE_BUCKETS[id] : undefined;
    if (meta && fin(util) && util >= 0) {
      pushWin(windows, { id, label: meta[0], pct: util * 100, reset, mins: meta[1], exh: status === "rejected", warn: status === "allowed_warning", dedupe: true });
    }
  };
  if (isObj(info.unifiedWindows)) {
    for (const [k, e] of Object.entries(info.unifiedWindows)) if (isObj(e)) add(k, e.utilization, e.resetsAt ?? e.resets_at, e.status ?? info.status);
  }
  if (!windows.length) add(info.rateLimitType, info.utilization, info.resetsAt, info.status);
  const credits: ExternalAgentQuotaCredits | undefined =
    info.isUsingOverage === true || info.overageInUse === true || info.overageEnabled === true ? { hasCredits: true, isExtraUsage: true } : undefined;
  if (!windows.length && !credits) return undefined;
  const ord = info.status === "rejected" ? false : info.status === "allowed" || info.status === "allowed_warning" ? true : undefined;
  return okQuota("claude-code", "passive_run", fetchedAt, windows, { ordinaryUsageAllowed: ord, credits });
}

export const isGrokTeamManagedOutput = (t: string): boolean => /usage limits are managed by your team/i.test(t);
export const isGrokNotSignedInText = (t: string): boolean => /\bnot signed in\b|not authenticated|not logged in|authentication required/i.test(t);
export const isGrokShellRouteUnavailableText = (t: string): boolean => /can't show your plan's usage|can't report usage|background service|leader\.sock|daemon/i.test(t);

export function parseGrokBillingPayload(payload: unknown, fetchedAt = Date.now()): ExternalAgentQuotaProbeResult | undefined {
  if (!isObj(payload)) return undefined;
  const cfg = isObj(payload.config) ? payload.config : payload;
  const planLabel = normalizeQuotaPlanLabel("grok", pick(payload, cfg, ["subscriptionTier", "subscription_tier", "plan", "tier"]));
  const windows: ExternalAgentQuotaWindow[] = [];
  const period = isObj(cfg.currentPeriod) ? cfg.currentPeriod : isObj(payload.currentPeriod) ? payload.currentPeriod : undefined;
  const end = period?.end ?? period?.endsAt ?? pick(cfg, payload, ["resetsAt", "resetAt"]);
  pushWin(windows, { id: "period", label: "Period", pct: pick(cfg, payload, ["creditUsagePercent", "usagePercent", "usedPercent"]), reset: end });
  const list = Array.isArray(payload.windows) ? payload.windows : Array.isArray(cfg.windows) ? cfg.windows : [];
  for (const [i, item] of list.entries()) {
    if (!isObj(item)) continue;
    const mins = pos(item.windowMinutes) ? Math.round(item.windowMinutes) : undefined;
    pushWin(windows, {
      id: `w:${i}`, label: sanitizeBucketLabel(item.label) ?? durLabel(mins, `W${i + 1}`),
      pct: item.usedPercent ?? item.utilization ?? item.usagePercent ?? item.percent,
      reset: item.resetsAt ?? item.resets_at ?? end, mins,
    });
  }
  let credits: ExternalAgentQuotaCredits | undefined;
  const prepaid = pick(cfg, payload, ["prepaidBalance"]), onDemand = pick(cfg, payload, ["onDemandUsed"]), limit = pick(cfg, payload, ["monthlyLimit"]);
  if (fin(prepaid)) {
    const balanceText = formatQuotaCurrencyAmount(prepaid * 100, "USD");
    if (balanceText) credits = { hasCredits: prepaid > 0, balanceText };
  } else if (fin(onDemand)) {
    const balanceText = usedOverLimit(onDemand * 100, pos(limit) ? limit * 100 : undefined, "USD");
    if (balanceText) credits = { hasCredits: true, isExtraUsage: true, balanceText, ...(pos(limit) ? { usedPercent: clampQuotaPercent((onDemand / limit) * 100) } : {}) };
  }
  if (!windows.length && !credits && !planLabel) return undefined;
  return okQuota("grok", "live", fetchedAt, windows, { planLabel, credits });
}
