import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Model, Models } from "@earendil-works/pi-ai";
import { defineDoc, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import * as P from "@kulo/protocol";
import { KuloHttpError } from "./core/errors.js";
import { SerialQueue } from "./core/json-store.js";
import { asRecord, compact } from "./core/validation.js";

const VALID_SCOPES = new Set<string>(["all_background", "schedules_only", "assistant_only"]);
type UsageCapCategory = "schedule" | "assistant" | "personality" | "batch";

export class UsageCapsError extends KuloHttpError {
  constructor(status: number, code: string, message: string) { super(status, code, message); this.name = "UsageCapsError"; }
}

const defaultUsageCapsConfig = (): P.UsageCapsConfig => ({
  enabled: false, dailyTokenLimit: 1_000_000, weeklyTokenLimit: null, dailyCostUsdLimit: null, weeklyCostUsdLimit: null, scope: "all_background",
});
const emptyBucket = (): P.UsageBucketTotals => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, calls: 0 });
const pad2 = (n: number) => String(n).padStart(2, "0");
const localDayKey = (ts: number) => { const d = new Date(ts); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const localWeekKey = (ts: number) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + (d.getDay() === 0 ? -6 : 1 - d.getDay())); return localDayKey(d.getTime()); };
const nextReset = (ts: number, weekly: boolean) => {
  const d = new Date(ts);
  if (!weekly) { d.setHours(24, 0, 0, 0); return d.getTime(); }
  d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + (d.getDay() === 0 ? 1 : 8 - d.getDay())); return d.getTime();
};

export function isLoopbackBaseUrl(baseUrl?: string): boolean {
  if (!baseUrl) return false;
  if (P.isPrivateLocalModelEndpoint(baseUrl)) return true;
  try { return new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "") === "0.0.0.0"; } catch { return false; }
}

interface UsageLedgerState {
  revision: number; config: P.UsageCapsConfig; todayKey: string; weekKey: string;
  today: P.UsageBucketTotals; week: P.UsageBucketTotals; updatedAt: number;
}
const initialLedger = (now: number): UsageLedgerState => ({
  revision: 1, config: defaultUsageCapsConfig(), todayKey: localDayKey(now), weekKey: localWeekKey(now),
  today: emptyBucket(), week: emptyBucket(), updatedAt: now,
});

export const UsageLedgerDoc = defineDoc<UsageLedgerState & JsonObject>({
  kind: "kulo.usage-ledger", version: 1, scope: "session",
  initial: () => initialLedger(Date.now()) as UsageLedgerState & JsonObject,
  checkpointWhen: (_v, _ops, info) => info.deltasSinceBase >= 24,
});

function validateLimit(raw: unknown, max: number, integer: boolean, label: string): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw > max) {
    throw new UsageCapsError(400, "invalid_usage_caps", `${label}必须是 1 至 ${max} 之间的有效数字或留空。`);
  }
  if (integer && !Number.isInteger(raw)) throw new UsageCapsError(400, "invalid_usage_caps", `${label}必须为整数。`);
  return integer ? Math.round(raw) : Math.round(raw * 1000) / 1000;
}

function validateConfig(raw: unknown): P.UsageCapsConfig {
  const obj = asRecord(raw);
  if (!obj) throw new UsageCapsError(400, "invalid_usage_caps", "用量保护配置无效。");
  if (typeof obj.enabled !== "boolean") throw new UsageCapsError(400, "invalid_usage_caps", "请指定是否启用后台用量上限。");
  const scope = (obj.scope ?? "all_background") as P.UsageCapsScope;
  if (!VALID_SCOPES.has(scope)) throw new UsageCapsError(400, "invalid_usage_caps", "暂停范围无效。");
  const cfg: P.UsageCapsConfig = {
    enabled: obj.enabled, scope,
    dailyTokenLimit: validateLimit(obj.dailyTokenLimit, 1_000_000_000, true, "每日 Token 上限"),
    weeklyTokenLimit: validateLimit(obj.weeklyTokenLimit, 1_000_000_000, true, "每周 Token 上限"),
    dailyCostUsdLimit: validateLimit(obj.dailyCostUsdLimit, 100_000, false, "每日费用上限"),
    weeklyCostUsdLimit: validateLimit(obj.weeklyCostUsdLimit, 100_000, false, "每周费用上限"),
  };
  if (cfg.enabled && !cfg.dailyTokenLimit && !cfg.weeklyTokenLimit && !cfg.dailyCostUsdLimit && !cfg.weeklyCostUsdLimit) {
    throw new UsageCapsError(400, "invalid_usage_caps", "启用上限保护时，请至少设置一项每日或每周额度。");
  }
  return cfg;
}

const capEntries = (c: P.UsageCapsConfig, t: P.UsageBucketTotals, w: P.UsageBucketTotals): readonly [number | null, number, P.UsageCapReason, boolean][] => [
  [c.dailyTokenLimit, t.totalTokens, "daily_tokens", false], [c.dailyCostUsdLimit, t.costUsd, "daily_cost", false],
  [c.weeklyTokenLimit, w.totalTokens, "weekly_tokens", true], [c.weeklyCostUsdLimit, w.costUsd, "weekly_cost", true],
];

function evaluateCap(cfg: P.UsageCapsConfig, today: P.UsageBucketTotals, week: P.UsageBucketTotals, now: number): { capped: boolean; capReason?: P.UsageCapReason; resetAt: number | null } {
  if (!cfg.enabled) return { capped: false, resetAt: null };
  for (const [limit, used, capReason, weekly] of capEntries(cfg, today, week)) {
    if (limit !== null && used >= limit) return { capped: true, capReason, resetAt: nextReset(now, weekly) };
  }
  return { capped: false, resetAt: null };
}

const maxRatio = (c: P.UsageCapsConfig, t: P.UsageBucketTotals, w: P.UsageBucketTotals) =>
  !c.enabled ? 0 : Math.max(0, ...capEntries(c, t, w).map(([l, u]) => (l ? u / l : 0)));

export class KuloUsageCaps {
  readonly #options: { harness: Harness; now?: () => number; onChanged?: () => void | Promise<void> };
  readonly #queue = new SerialQueue();
  #state: UsageLedgerState;
  #dirty = false;
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: { harness: Harness; now?: () => number; onChanged?: () => void | Promise<void> }) {
    this.#options = options;
    this.#state = initialLedger(this.#now());
  }

  #now() { return this.#options.now?.() ?? Date.now(); }
  #rollover(now: number) {
    const dk = localDayKey(now); const wk = localWeekKey(now);
    if (this.#state.todayKey !== dk) { this.#state.todayKey = dk; this.#state.today = emptyBucket(); this.#dirty = true; }
    if (this.#state.weekKey !== wk) { this.#state.weekKey = wk; this.#state.week = emptyBucket(); this.#dirty = true; }
  }
  #cloneState(): UsageLedgerState {
    const s = this.#state;
    return { revision: s.revision, config: { ...s.config }, todayKey: s.todayKey, weekKey: s.weekKey, today: { ...s.today }, week: { ...s.week }, updatedAt: s.updatedAt };
  }

  async start(): Promise<void> {
    const stored = await this.#options.harness.snapshot(UsageLedgerDoc, BACKGROUND_CONTEXT);
    if (!stored) return;
    const now = this.#now();
    this.#state = {
      revision: Number.isInteger(stored.revision) && stored.revision >= 1 ? stored.revision : 1,
      config: { ...defaultUsageCapsConfig(), ...(stored.config ?? {}) },
      todayKey: stored.todayKey || localDayKey(now), weekKey: stored.weekKey || localWeekKey(now),
      today: { ...emptyBucket(), ...(stored.today ?? {}) }, week: { ...emptyBucket(), ...(stored.week ?? {}) },
      updatedAt: stored.updatedAt || now,
    };
    this.#rollover(now);
  }

  snapshot(): P.UsageCapsSnapshot {
    const now = this.#now();
    this.#rollover(now);
    const status = evaluateCap(this.#state.config, this.#state.today, this.#state.week, now);
    return compact({ ...this.#cloneState(), capped: status.capped, capReason: status.capReason, resetAt: status.resetAt });
  }

  isCappedFor(category: UsageCapCategory) {
    const now = this.#now();
    this.#rollover(now);
    const s = this.#state.config.scope;
    const applies = s === "all_background" || (s === "schedules_only" && category === "schedule") || (s === "assistant_only" && category === "assistant");
    return !this.#state.config.enabled || !applies ? { capped: false, resetAt: null } : evaluateCap(this.#state.config, this.#state.today, this.#state.week, now);
  }

  recordUsage(
    model: { baseUrl?: string; provider?: string; id?: string } | undefined,
    usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } } | undefined,
  ): void {
    if (!usage || (model && isLoopbackBaseUrl(model.baseUrl))) return;
    const intVal = (v: number | undefined) => (Number.isFinite(v) ? Math.max(0, Math.round(v!)) : 0);
    const input = intVal(usage.input); const output = intVal(usage.output);
    const total = Number.isFinite(usage.totalTokens) && usage.totalTokens! > 0
      ? Math.round(usage.totalTokens!) : input + output + intVal(usage.cacheRead) + intVal(usage.cacheWrite);
    const cost = Number.isFinite(usage.cost?.total) && usage.cost!.total! > 0 ? usage.cost!.total! : 0;
    if (total === 0 && cost === 0) return;
    const now = this.#now();
    this.#rollover(now);
    const prevR = maxRatio(this.#state.config, this.#state.today, this.#state.week);
    for (const b of [this.#state.today, this.#state.week]) {
      b.inputTokens += input; b.outputTokens += output; b.totalTokens += total;
      b.costUsd = Math.round((b.costUsd + cost) * 1_000_000) / 1_000_000; b.calls += 1;
    }
    this.#state.updatedAt = now; this.#dirty = true;
    const nextR = maxRatio(this.#state.config, this.#state.today, this.#state.week);
    if ((prevR < 0.8 && nextR >= 0.8) || (prevR < 1 && nextR >= 1)) void this.flush();
    else if (!this.#closed && !this.#flushTimer) {
      this.#flushTimer = setTimeout(() => { this.#flushTimer = undefined; void this.flush(); }, this.#state.config.enabled ? 60_000 : 300_000);
      this.#flushTimer.unref();
    }
  }

  async updateConfig(expectedRevision: number, rawConfig: unknown): Promise<P.UsageCapsSnapshot> {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) throw new UsageCapsError(400, "invalid_usage_caps", "配置版本无效。");
    const nextConfig = validateConfig(rawConfig);
    return this.#queue.run(async () => {
      if (this.#state.revision !== expectedRevision) throw new UsageCapsError(409, "usage_caps_conflict", "用量保护配置已在别处更新，请刷新后重试。");
      const now = this.#now();
      this.#rollover(now);
      this.#state.config = nextConfig; this.#state.revision += 1; this.#state.updatedAt = now; this.#dirty = true;
      await this.#persistNow();
      await this.#options.onChanged?.();
      return this.snapshot();
    });
  }

  async #persistNow(): Promise<void> {
    if (!this.#dirty) return;
    const snap = this.#cloneState();
    this.#dirty = false;
    await this.#options.harness.commit(async (tx) => { Object.assign(await tx.doc(UsageLedgerDoc), snap); }, BACKGROUND_CONTEXT);
  }

  async flush(): Promise<void> {
    if (this.#flushTimer) { clearTimeout(this.#flushTimer); this.#flushTimer = undefined; }
    if (this.#dirty) await this.#queue.run(() => this.#persistNow());
  }

  async close(): Promise<void> { this.#closed = true; await this.flush().catch(() => {}); }
}

export function withUsageMeterModels(baseModels: Models, getMeter: () => Pick<KuloUsageCaps, "recordUsage"> | undefined): Models {
  const meter = (model: unknown, usage: AssistantMessage["usage"] | undefined) => {
    try { getMeter()?.recordUsage(model as Model<any> | undefined, usage); } catch {}
  };
  return new Proxy(baseModels, {
    get(target, prop, receiver) {
      if (prop === "complete" || prop === "completeSimple" || prop === "stream" || prop === "streamSimple") {
        const fn = Reflect.get(target, prop, target) as (...a: unknown[]) => unknown;
        if (typeof fn !== "function") return fn;
        if (prop.startsWith("complete")) {
          return async (...args: unknown[]) => { const msg = (await fn.apply(target, args)) as AssistantMessage; meter(args[0], msg?.usage); return msg; };
        }
        return (...args: unknown[]) => {
          const stream = fn.apply(target, args) as { result?: () => Promise<AssistantMessage> } | undefined;
          if (stream && typeof stream.result === "function") void stream.result().then((msg) => meter(args[0], msg?.usage), () => {});
          return stream;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function computeCapDeferredDueAt(
  ticket: { schedule?: { repeatEverySeconds?: number; anchorAt?: number; nextRunAt?: number | null } }, resetAt: number, now: number,
): number {
  const minTarget = Math.max(resetAt, now + 60_000);
  const repeatMs = ticket.schedule?.repeatEverySeconds ? ticket.schedule.repeatEverySeconds * 1000 : 0;
  const anchor = ticket.schedule?.anchorAt;
  return repeatMs > 0 && anchor !== undefined && Number.isFinite(anchor)
    ? anchor + Math.max(1, Math.ceil(Math.max(0, minTarget - anchor) / repeatMs)) * repeatMs : minTarget;
}
