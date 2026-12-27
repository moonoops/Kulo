import * as P from "@kulo/protocol";
import type { GrokQuotaCliRunner, probeGrokQuota } from "./external-agent-acp.js";
import type { ClaudeAuthStatusProbe, probeClaudeQuota, probeClaudeQuotaWithAuth } from "./external-agent-claude.js";
import type { probeCodexQuota } from "./external-agent-codex.js";
import { arr, defined, errMsg, isObj, trim, tryOr, V, type ExternalAgentPipeFactory } from "./external-agent-rpc.js";

type Kind = P.ExternalAgentKind;
type Res = P.ExternalAgentQuotaProbeResult;
type Win = P.ExternalAgentQuotaWindow;
type Cred = P.ExternalAgentQuotaCredits;

const BALANCE_RE = /^[$€£¥₩A-Z0-9.,/\s-]{1,48}$/;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const LOCAL_PATH_RE = /(?:\/Users\/|\/home\/|\/private\/var\/|[A-Za-z]:\\Users\\)[^\s"'`:;,)\]]+/gi;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const mkMap = (spec: string) => Object.fromEntries(spec.split("|").map((p) => p.split(":")));
const PLAN_LABELS: Readonly<Partial<Record<Kind, Readonly<Record<string, string>>>>> = {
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
const normWs = (s: string, max: number) => s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const pick = (a: Record<string, unknown>, b: Record<string, unknown>, keys: readonly string[]) => {
  for (const k of keys) {
    if (a[k] !== undefined) return a[k];
    if (b[k] !== undefined) return b[k];
  }
};
export const quotaStatus = (kind: Kind, status: Res["status"], error?: string, fetchedAt = Date.now()): Res =>
  defined({ kind, status, source: "live" as const, fetchedAt, windows: [], error: error || undefined });

export interface QuotaProbeOptions {
  getBlockedEnvNames?: () => Iterable<string>;
  pipeFactory?: ExternalAgentPipeFactory;
  claudeAuthStatus?: (executable: string, signal?: AbortSignal) => Promise<ClaudeAuthStatusProbe>;
  claudeQuotaProbe?: typeof probeClaudeQuota;
  grokQuotaRunner?: GrokQuotaCliRunner;
}

// The adapters use the parsers below. Inject their entry points to keep the
// dependency one-way and avoid constructing a Grok pipe for other clients.
export async function executeQuotaProbe(
  kind: P.QuotaSupportedExternalAgentKind,
  input: { executable: string; cwd: string; controlRoot: string; signal: AbortSignal; redact: (v: string) => string },
  options: QuotaProbeOptions,
  adapters: {
    codex: typeof probeCodexQuota; claude: typeof probeClaudeQuotaWithAuth; grok: typeof probeGrokQuota;
    grokPipe: () => ExternalAgentPipeFactory; pathEnv: (path: string) => string; runtimePaths: (exe: string) => string[];
  },
): Promise<Res> {
  if (kind === "codex") return adapters.codex({ ...input, pipeFactory: options.pipeFactory });
  if (kind === "claude-code") return adapters.claude({
    ...input, blockedEnvNames: options.getBlockedEnvNames?.(),
    authStatus: options.claudeAuthStatus, quotaProbe: options.claudeQuotaProbe,
  });
  const { executable, cwd, signal, redact } = input;
  return adapters.grok({
    executable, cwd, pathEnv: adapters.pathEnv(process.env.PATH ?? ""), pipeFactory: adapters.grokPipe(),
    runtimePaths: adapters.runtimePaths(executable), runner: options.grokQuotaRunner, signal, redact,
  });
}

export async function runQuotaProbe(
  kind: Kind, signal: AbortSignal | undefined, redact: ((v: string) => string) | undefined, fallbackMsg: string, fn: () => Promise<Res>,
): Promise<Res> {
  if (signal?.aborted) return quotaStatus(kind, "unavailable", "Quota check aborted");
  try {
    return await fn();
  } catch (err) {
    return quotaStatus(kind, "unavailable", sanitizeQuotaError(errMsg(err, fallbackMsg), redact));
  }
}
const okQuota = (
  kind: Kind, source: "live" | "passive_run", fetchedAt: number, windows: Win[],
  extra?: { planLabel?: string; ordinaryUsageAllowed?: boolean; credits?: Cred },
): Res => defined({ kind, status: "ok" as const, source, fetchedAt, windows, planLabel: extra?.planLabel || undefined, ordinaryUsageAllowed: extra?.ordinaryUsageAllowed, credits: extra?.credits });
export const clampQuotaPercent = (v: number): number => (Number.isFinite(v) ? Math.min(100, Math.max(0, Math.round(v))) : 0);
export function normalizeQuotaTimestampMs(v: unknown): number | undefined {
  const s = trim(v);
  const n = pos(v) ? v : s && /^\d+(?:\.\d+)?$/.test(s) ? Number(s) : undefined;
  if (pos(n)) return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
  if (!s) return undefined;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(?:[Zz]|([+-])(\d{2}):?(\d{2}))?)?$/.exec(s);
  if (!iso) return undefined;
  const [y, mo, dy, hr, mi, sc, oh, om] = [
    +iso[1]!, +iso[2]!, +iso[3]!, +(iso[4] ?? 0), +(iso[5] ?? 0), +(iso[6] ?? 0), +(iso[8] ?? 0), +(iso[9] ?? 0),
  ];
  if (mo < 1 || mo > 12 || dy < 1 || dy > 31 || hr > 23 || mi > 59 || sc > 59 || oh > 23 || om > 59) return undefined;
  const cal = new Date(0);
  cal.setUTCFullYear(y, mo - 1, dy);
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== dy) return undefined;
  const p = Date.parse(s);
  return pos(p) ? Math.round(p) : undefined;
}
export function normalizeQuotaPlanLabel(kind: Kind, raw: unknown): string | undefined {
  const k = trim(raw)?.toLowerCase().replace(/[\s-]+/g, "_");
  const map = Object.hasOwn(PLAN_LABELS, kind) ? PLAN_LABELS[kind] : undefined;
  return k && k !== "unknown" && k !== "none" && map && Object.hasOwn(map, k) ? map[k] : undefined;
}
export function sanitizeQuotaError(raw: unknown, extraRedact?: (v: string) => string): string | undefined {
  if (typeof raw !== "string") return undefined;
  let t = P.redactSensitiveText(raw);
  if (extraRedact) t = P.redactSensitiveText(extraRedact(t));
  return normWs(t.replace(EMAIL_RE, "[email]").replace(LOCAL_PATH_RE, "[path]").replace(UUID_RE, "[id]"), 200) || undefined;
}
export function sanitizeQuotaBalanceText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.replace(/\s+/g, " ").trim();
  return t && BALANCE_RE.test(t) ? t : undefined;
}
export function formatQuotaCurrencyAmount(minorUnits: number, currency?: string | null): string | undefined {
  if (!Number.isFinite(minorUnits)) return undefined;
  const cur = trim(currency);
  const code = cur && /^[A-Za-z]{3}$/.test(cur) ? cur.toUpperCase() : "USD";
  return tryOr(() => {
    const fmt = new Intl.NumberFormat("en-US", { style: "currency", currency: code });
    const d = fmt.resolvedOptions().maximumFractionDigits ?? 2;
    const major = minorUnits / 10 ** d;
    return sanitizeQuotaBalanceText(fmt.format(major).replace(/\u00a0/g, " ")) ?? sanitizeQuotaBalanceText(`${code} ${major.toFixed(d)}`);
  }, sanitizeQuotaBalanceText(`$${(minorUnits / 100).toFixed(2)}`));
}
const extraCredits = (used: unknown, lim: unknown, cur: string, pct: unknown, reqBal: boolean): Cred | undefined => {
  const u = fin(used) ? formatQuotaCurrencyAmount(used, cur) : undefined;
  const l = pos(lim) ? formatQuotaCurrencyAmount(lim, cur) : undefined;
  const balanceText = u && l ? sanitizeQuotaBalanceText(`${u} / ${l}`) : u;
  if (reqBal && !balanceText) return undefined;
  return defined({ hasCredits: true, isExtraUsage: true, balanceText, usedPercent: fin(pct) ? clampQuotaPercent(pct) : undefined });
};
const durLabel = (m: number | undefined, fb: string) => !pos(m) ? fb : m < 60 ? `${Math.round(m)}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
const severityOf = (pct: number, exh = false, warn = false): P.ExternalAgentQuotaSeverity => exh || pct >= 95 ? "exhausted" : warn || pct >= 80 ? "warning" : "normal";
function sanitizeBucketLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const c = normWs(raw, 40);
  if (!c || EMAIL_RE.test(c)) {
    EMAIL_RE.lastIndex = 0;
    return undefined;
  }
  return /^[A-Za-z0-9][A-Za-z0-9._/\s-]{0,39}$/.test(c) ? c : undefined;
}
function pushWin(
  out: Win[], id: string, label: string, pct: unknown, reset?: unknown, mins?: number,
  o?: { bucket?: string; exh?: boolean; warn?: boolean; dedupe?: boolean },
): void {
  if (out.length >= 16 || !fin(pct)) return;
  const cid = id.slice(0, 80);
  if (o?.dedupe && out.some((w) => w.id === cid)) return;
  const usedPercent = clampQuotaPercent(pct);
  out.push(defined({
    id: cid, label: label.slice(0, 80), usedPercent, severity: severityOf(usedPercent, o?.exh, o?.warn),
    windowMinutes: mins, resetsAt: normalizeQuotaTimestampMs(reset), bucketLabel: o?.bucket || undefined,
  }));
}

const { clean: C, bool: B, optBool: OB, fin: F, oneOf: E, opt: O, list: L, shape: H } = V;
const validProbeShape = H({
  kind: E(P.EXTERNAL_AGENT_KINDS), status: E("ok api_key_billing unauthenticated unsupported unavailable"),
  source: E("live passive_run"), fetchedAt: F(0, Infinity, true), planLabel: O(C(48)), ordinaryUsageAllowed: OB, error: O(C(400)),
  windows: L(16, H({
    id: C(80), label: C(80), usedPercent: F(0, 100), windowMinutes: O(F(0, Infinity, true)),
    resetsAt: O(F(0, Infinity, true)), severity: O(E("normal warning exhausted")), bucketLabel: O(C(80)),
  }, true)),
  credits: O(H({ hasCredits: B, unlimited: OB, isExtraUsage: OB, balanceText: O((x) => C(48)(x) && BALANCE_RE.test(x as string)), usedPercent: O(F(0, 100)) }, true)),
}, true);
export const isValidQuotaProbeResult = (v: unknown): v is Res => validProbeShape(v);

export function mergeQuotaProbeResults(prev: Res | undefined, inc: Res): Res {
  if (!prev || prev.kind !== inc.kind || prev.status !== "ok" || inc.status !== "ok") return inc;
  const windows = prev.windows.map((w) => ({ ...w }));
  const byId = new Map(windows.map((w, i) => [w.id, i]));
  for (const w of inc.windows) {
    const idx = byId.get(w.id);
    if (idx !== undefined) windows[idx] = { ...windows[idx], ...w };
    else if (windows.length < 16) {
      byId.set(w.id, windows.length);
      windows.push({ ...w });
    }
  }
  return okQuota(inc.kind, inc.source, inc.fetchedAt, windows, {
    planLabel: inc.planLabel ?? prev.planLabel,
    ordinaryUsageAllowed: inc.ordinaryUsageAllowed ?? prev.ordinaryUsageAllowed,
    credits: inc.credits ?? prev.credits,
  });
}

function parseCodexCredits(raw: unknown): Cred | undefined {
  if (!isObj(raw)) return undefined;
  const hasCredits = Boolean(raw.hasCredits);
  const unlimited = typeof raw.unlimited === "boolean" ? raw.unlimited : undefined;
  let balanceText: string | undefined;
  if (typeof raw.balance === "string" || typeof raw.balance === "number") {
    const s = String(raw.balance).trim();
    balanceText = /^-?\d+(?:\.\d+)?$/.test(s) && Number.isFinite(Number(s))
      ? sanitizeQuotaBalanceText(`$${Number(s).toFixed(2)}`) : sanitizeQuotaBalanceText(s);
  }
  return hasCredits || unlimited || balanceText ? defined({ hasCredits, unlimited, balanceText }) : undefined;
}

export function parseCodexRateLimitsSnapshot(
  payload: unknown, opts: { source: "live" | "passive_run"; fetchedAt?: number; accountPlanType?: unknown },
): Res | undefined {
  if (!isObj(payload)) return undefined;
  const ordinary = typeof payload.ordinaryUsageAllowed === "boolean" ? payload.ordinaryUsageAllowed : undefined;
  const buckets: Array<[string, Record<string, unknown>]> = isObj(payload.rateLimitsByLimitId)
    ? Object.entries(payload.rateLimitsByLimitId).filter((e): e is [string, Record<string, unknown>] => isObj(e[1]))
      .sort(([a], [b]) => (a === "codex" ? -1 : b === "codex" ? 1 : a.localeCompare(b))) : [];
  if (!buckets.length) {
    const s = isObj(payload.rateLimits) ? payload.rateLimits : payload;
    buckets.push([trim(s.limitId) ?? "codex", s]);
  }
  let planLabel = normalizeQuotaPlanLabel("codex", opts.accountPlanType);
  let credits: Cred | undefined;
  const windows: Win[] = [];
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
      pushWin(windows, `${key}:${slot}`, bucket ? `${bucket} ${dur}` : dur, rw.usedPercent, rw.resetsAt, mins, { bucket, exh });
    }
  }
  if (!windows.length && !credits && !planLabel && ordinary === undefined) return undefined;
  return okQuota("codex", opts.source, opts.fetchedAt ?? Date.now(), windows, { planLabel, ordinaryUsageAllowed: ordinary, credits });
}

export function parseClaudeControlUsageResponse(response: unknown, fetchedAt = Date.now()): Res {
  if (!isObj(response)) return quotaStatus("claude-code", "unavailable", "Unexpected Claude usage payload", fetchedAt);
  const planLabel = normalizeQuotaPlanLabel("claude-code", response.subscription_type);
  const limits = isObj(response.rate_limits) ? response.rate_limits : null;
  if (response.rate_limits_available !== true || !limits) {
    const isApi = response.subscription_type == null;
    return defined({ ...quotaStatus("claude-code", isApi ? "api_key_billing" : "unavailable", isApi ? undefined : "Rate limits unavailable", fetchedAt), planLabel });
  }
  const windows: Win[] = [];
  for (const [key, [label, mins, ctrl]] of Object.entries(CLAUDE_BUCKETS)) {
    const e = ctrl ? limits[key] : undefined;
    if (isObj(e)) pushWin(windows, key, label, e.utilization, e.resets_at, mins);
  }
  for (const raw of arr(limits.model_scoped)) {
    const model = isObj(raw) ? sanitizeBucketLabel(raw.display_name) : undefined;
    if (!model) continue;
    const r = raw as Record<string, unknown>;
    pushWin(windows, `model:${model.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`, `${model} 7d`, r.utilization, r.resets_at, 10080, { bucket: model, dedupe: true });
  }
  const ex = isObj(limits.extra_usage) && limits.extra_usage.is_enabled === true ? limits.extra_usage : undefined;
  const credits = ex ? extraCredits(ex.used_credits, ex.monthly_limit, typeof ex.currency === "string" ? ex.currency : "USD", ex.utilization, false) : undefined;
  return okQuota("claude-code", "live", fetchedAt, windows, { planLabel, credits });
}

/** Passive SDKRateLimitInfo parser (utilization is a 0-1+ ratio, resetsAt is Unix seconds). */
export function parseClaudeRateLimitEvent(info: unknown, fetchedAt = Date.now()): Res | undefined {
  if (!isObj(info)) return undefined;
  const windows: Win[] = [];
  const add = (rawType: unknown, util: unknown, reset: unknown, status: unknown) => {
    const id = trim(rawType, 80) ?? "";
    const meta = id && id !== "seven_day_oauth_apps" && Object.hasOwn(CLAUDE_BUCKETS, id) ? CLAUDE_BUCKETS[id] : undefined;
    if (meta && fin(util) && util >= 0) {
      pushWin(windows, id, meta[0], util * 100, reset, meta[1], { exh: status === "rejected", warn: status === "allowed_warning", dedupe: true });
    }
  };
  if (isObj(info.unifiedWindows)) {
    for (const [k, e] of Object.entries(info.unifiedWindows)) {
      if (isObj(e)) add(k, e.utilization, e.resetsAt ?? e.resets_at, e.status ?? info.status);
    }
  }
  if (!windows.length) add(info.rateLimitType, info.utilization, info.resetsAt, info.status);
  const credits: Cred | undefined = info.isUsingOverage === true || info.overageInUse === true || info.overageEnabled === true
    ? { hasCredits: true, isExtraUsage: true } : undefined;
  if (!windows.length && !credits) return undefined;
  const ord = info.status === "rejected" ? false : info.status === "allowed" || info.status === "allowed_warning" ? true : undefined;
  return okQuota("claude-code", "passive_run", fetchedAt, windows, { ordinaryUsageAllowed: ord, credits });
}

export const isGrokTeamManagedOutput = (t: string): boolean => /usage limits are managed by your team/i.test(t);
export const isGrokNotSignedInText = (t: string): boolean => /\bnot signed in\b|not authenticated|not logged in|authentication required/i.test(t);
export const isGrokShellRouteUnavailableText = (t: string): boolean => /can't show your plan's usage|can't report usage|background service|leader\.sock|daemon/i.test(t);

export function parseGrokBillingPayload(payload: unknown, fetchedAt = Date.now()): Res | undefined {
  if (!isObj(payload)) return undefined;
  const cfg = isObj(payload.config) ? payload.config : payload;
  const g = (...ks: string[]) => pick(cfg, payload, ks);
  const planLabel = normalizeQuotaPlanLabel("grok", pick(payload, cfg, ["subscriptionTier", "subscription_tier", "plan", "tier"]));
  const windows: Win[] = [];
  const period = isObj(cfg.currentPeriod) ? cfg.currentPeriod : isObj(payload.currentPeriod) ? payload.currentPeriod : undefined;
  const end = period?.end ?? period?.endsAt ?? g("resetsAt", "resetAt");
  pushWin(windows, "period", "Period", g("creditUsagePercent", "usagePercent", "usedPercent"), end);
  for (const [i, item] of (Array.isArray(payload.windows) ? payload.windows : arr(cfg.windows)).entries()) {
    if (!isObj(item)) continue;
    const mins = pos(item.windowMinutes) ? Math.round(item.windowMinutes) : undefined;
    const pct = item.usedPercent ?? item.utilization ?? item.usagePercent ?? item.percent;
    pushWin(windows, `w:${i}`, sanitizeBucketLabel(item.label) ?? durLabel(mins, `W${i + 1}`), pct, item.resetsAt ?? item.resets_at ?? end, mins);
  }
  const prepaid = g("prepaidBalance");
  const onDemand = g("onDemandUsed");
  const limit = g("monthlyLimit");
  let credits: Cred | undefined;
  if (fin(prepaid)) {
    const balanceText = formatQuotaCurrencyAmount(prepaid * 100, "USD");
    if (balanceText) credits = { hasCredits: prepaid > 0, balanceText };
  } else if (fin(onDemand)) {
    credits = extraCredits(onDemand * 100, pos(limit) ? limit * 100 : undefined, "USD", pos(limit) ? (onDemand / limit) * 100 : undefined, true);
  }
  if (!windows.length && !credits && !planLabel) return undefined;
  return okQuota("grok", "live", fetchedAt, windows, { planLabel, credits });
}
